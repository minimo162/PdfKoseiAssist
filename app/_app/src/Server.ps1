# =====================================================================
# Server.ps1 — HttpListener APIサーバー
#
# 旧 server.ps1（静的配信のみ）の置換。既存 index.html はそのまま配信しつつ、
# 校正ジョブAPIを追加する。旧サーバーのハートビート/自動終了も踏襲。
#
# API:
#   GET  /api/ready-state                 Copilot準備状態（warmupバッジ用）
#   POST /api/review/jobs                 ジョブ投入（JSON: packets[].{packet_id,prompt,text,pdf_base64,pdf_name,text_name}）
#   GET  /api/review/jobs/{id}            ジョブ状態
#   GET  /api/review/jobs/{id}/result     パケット別の回答JSON
#   POST /api/review/cancel               実行中ジョブの中止
#   POST /api/review/pass-stats           pass単位統計のCSV追記（localhost限定・§7.1）
#   POST /api/open-copilot                Copilot画面を開く（サインイン用）
#   GET /api/drop/{id}/input/{n}  POST /api/drop/{id}/report
#   GET  /__health  /__heartbeat  /__page-closed  /__shutdown
# =====================================================================

. (Join-Path $PSScriptRoot 'PdfRenderer.ps1')

function Get-KoseiContentType {
    param([string]$Path)
    $ext = [System.IO.Path]::GetExtension($Path).ToLowerInvariant()
    switch ($ext) {
        '.html'  { return 'text/html; charset=utf-8' }
        '.htm'   { return 'text/html; charset=utf-8' }
        '.js'    { return 'text/javascript; charset=utf-8' }
        '.mjs'   { return 'text/javascript; charset=utf-8' }
        '.json'  { return 'application/json; charset=utf-8' }
        '.css'   { return 'text/css; charset=utf-8' }
        '.txt'   { return 'text/plain; charset=utf-8' }
        '.md'    { return 'text/markdown; charset=utf-8' }
        '.wasm'  { return 'application/wasm' }
        '.bcmap' { return 'application/octet-stream' }
        '.png'   { return 'image/png' }
        '.jpg'   { return 'image/jpeg' }
        '.jpeg'  { return 'image/jpeg' }
        '.svg'   { return 'image/svg+xml' }
        '.pdf'   { return 'application/pdf' }
        default  { return 'application/octet-stream' }
    }
}

function Send-KoseiBytes {
    param($Response, [int]$StatusCode, [string]$ContentType, [byte[]]$Body)
    try {
        if ($null -eq $Body) { $Body = New-Object byte[] 0 }
        $Response.StatusCode = $StatusCode
        $Response.ContentType = $ContentType
        $Response.Headers['Cache-Control'] = 'no-store'
        $Response.Headers['X-Content-Type-Options'] = 'nosniff'
        $Response.ContentLength64 = $Body.Length
        if ($Body.Length -gt 0) { $Response.OutputStream.Write($Body, 0, $Body.Length) }
    } catch {
        Write-KoseiLog ("応答送信エラー: " + $_.Exception.Message) 'WARN'
    } finally {
        try { $Response.OutputStream.Close() } catch {}
    }
}

function Send-KoseiText {
    param($Response, [int]$StatusCode, [string]$Text, [string]$ContentType = 'text/plain; charset=utf-8')
    Send-KoseiBytes -Response $Response -StatusCode $StatusCode -ContentType $ContentType -Body ([System.Text.Encoding]::UTF8.GetBytes([string]$Text))
}

function Send-KoseiJson {
    param($Response, [int]$StatusCode, $Object)
    $json = $Object | ConvertTo-Json -Depth 20
    Send-KoseiText -Response $Response -StatusCode $StatusCode -Text $json -ContentType 'application/json; charset=utf-8'
}

function Get-KoseiRequestHeaderInfo {
    param([Parameter(Mandatory=$true)]$Request, [Parameter(Mandatory=$true)][string]$Name)
    $present = $false
    $value = ''
    if ($null -ne $Request -and $null -ne $Request.Headers) {
        if ($Request.Headers -is [System.Collections.IDictionary]) {
            foreach ($k in $Request.Headers.Keys) {
                if ([string]::Equals([string]$k, $Name, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $raw = $Request.Headers[$k]
                    if ($null -ne $raw) {
                        $present = $true
                        $value = [string]$raw
                    }
                    break
                }
            }
        } else {
            $raw = $Request.Headers[$Name]
            if ($null -ne $raw) {
                $present = $true
                $value = [string]$raw
            }
        }
    }
    return [pscustomobject]@{ Present = $present; Value = $value }
}

function Test-KoseiAllowedHostHeader {
    param([Parameter(Mandatory=$true)]$Request, [Parameter(Mandatory=$true)][Uri]$ServerUri)
    $hostInfo = Get-KoseiRequestHeaderInfo -Request $Request -Name 'Host'
    if (-not $hostInfo.Present) {
        # Real HttpListenerRequest must always carry a valid Host header (DNS rebinding protection).
        if ($Request -is [System.Net.HttpListenerRequest]) { return $false }
        # Synthetic mock requests in tests may omit Host; validate Url authority when present.
        if ($null -ne $Request.PSObject.Properties['Url'] -and $null -ne $Request.Url) {
            $urlHost = [string]$Request.Url.Host
            $urlPort = [int]$Request.Url.Port
            if (@('127.0.0.1', 'localhost', '::1') -notcontains $urlHost.ToLowerInvariant()) { return $false }
            if ($urlPort -ne $ServerUri.Port) { return $false }
        }
        return $true
    }
    if ([string]::IsNullOrWhiteSpace($hostInfo.Value)) { return $false }
    $trimmed = $hostInfo.Value.Trim().ToLowerInvariant()
    $port = $ServerUri.Port
    $allowed = @("127.0.0.1:$port", "localhost:$port", "[::1]:$port")
    if ($port -eq 80) { $allowed += @('127.0.0.1', 'localhost', '[::1]') }
    return ($allowed -contains $trimmed)
}

function Test-KoseiAllowedSecFetchSite {
    param([Parameter(Mandatory=$true)]$Request)
    $sfs = Get-KoseiRequestHeaderInfo -Request $Request -Name 'Sec-Fetch-Site'
    if (-not $sfs.Present) { return $true }
    $val = $sfs.Value.Trim().ToLowerInvariant()
    return (@('same-origin', 'none') -contains $val)
}

function Test-KoseiSameOriginUri {
    param([Parameter(Mandatory=$true)][AllowEmptyString()][string]$Origin, [Parameter(Mandatory=$true)][Uri]$ServerUri)
    if ([string]::IsNullOrWhiteSpace($Origin) -or $Origin -eq 'null') { return $false }
    try {
        $originUri = [Uri]$Origin
        if ($originUri.Scheme -ne $ServerUri.Scheme -or $originUri.Host -ne $ServerUri.Host -or
            $originUri.Port -ne $ServerUri.Port -or $originUri.UserInfo -or
            $originUri.AbsolutePath -ne '/' -or $originUri.Query -or $originUri.Fragment) { return $false }
        return $true
    } catch { return $false }
}

function Test-KoseiLocalMutationRequest {
    param([Parameter(Mandatory=$true)]$Request, [Parameter(Mandatory=$true)]$ServerState)
    try {
        if ($null -eq $Request.RemoteEndPoint -or -not [System.Net.IPAddress]::IsLoopback($Request.RemoteEndPoint.Address)) { return $false }
    } catch { return $false }
    $serverUri = $null
    try {
        if ($null -eq $ServerState -or [string]::IsNullOrWhiteSpace([string]$ServerState.Url)) { return $false }
        $serverUri = [Uri]$ServerState.Url
    } catch { return $false }
    if (-not (Test-KoseiAllowedHostHeader -Request $Request -ServerUri $serverUri)) { return $false }
    if (-not (Test-KoseiAllowedSecFetchSite -Request $Request)) { return $false }
    $originInfo = Get-KoseiRequestHeaderInfo -Request $Request -Name 'Origin'
    if ($originInfo.Present) {
        if (-not (Test-KoseiSameOriginUri -Origin $originInfo.Value -ServerUri $serverUri)) { return $false }
    }
    return $true
}

function Test-KoseiLocalShutdownRequest {
    param([Parameter(Mandatory=$true)]$Request, [Parameter(Mandatory=$true)]$ServerState)
    # The server is intentionally loopback-only.  Keep the check explicit so a
    # future prefix change cannot turn the shutdown endpoint into a remote kill
    # switch.
    if ($Request.HttpMethod.ToUpperInvariant() -ne 'POST') { return $false }
    try {
        if ($null -eq $Request.RemoteEndPoint -or -not [System.Net.IPAddress]::IsLoopback($Request.RemoteEndPoint.Address)) { return $false }
    } catch { return $false }
    $origin = [string]$Request.Headers['Origin']
    # This page always uses a same-origin fetch.  Missing/blank/`null` Origin
    # would also be sent by sandboxed external documents, so do not treat it
    # as a local-only request even when the TCP peer is loopback.
    if ([string]::IsNullOrWhiteSpace($origin) -or $origin -eq 'null') { return $false }
    try {
        $serverUri = [Uri]$ServerState.Url
        if (-not (Test-KoseiAllowedHostHeader -Request $Request -ServerUri $serverUri)) { return $false }
        if (-not (Test-KoseiAllowedSecFetchSite -Request $Request)) { return $false }
        $originUri = [Uri]$origin
        if ($originUri.Scheme -ne $serverUri.Scheme -or $originUri.Host -ne $serverUri.Host -or
            $originUri.Port -ne $serverUri.Port -or $originUri.UserInfo -or
            $originUri.AbsolutePath -ne '/' -or $originUri.Query -or $originUri.Fragment) { return $false }
        return $true
    } catch { return $false }
}

function New-KoseiBodyTooLargeException {
    param([int64]$MaxBytes)
    $ex = [System.InvalidOperationException]::new(("リクエストが大きすぎます（上限 {0} bytes）。" -f $MaxBytes))
    $ex.Data['KoseiHttpStatusCode'] = 413
    return $ex
}

function Get-KoseiExceptionHttpStatusCode {
    param($ErrorRecord, [int]$Default = 400)
    $ex = if ($ErrorRecord -is [System.Management.Automation.ErrorRecord]) { $ErrorRecord.Exception } else { $ErrorRecord }
    while ($null -ne $ex) {
        try {
            if ($null -ne $ex.Data -and $ex.Data.Contains('KoseiHttpStatusCode')) {
                $code = [int]$ex.Data['KoseiHttpStatusCode']
                if ($code -ge 400 -and $code -le 599) { return $code }
            }
        } catch {}
        $ex = $ex.InnerException
    }
    return $Default
}

function Test-KoseiRequestHasBody {
    param($Request)
    if ($null -eq $Request) { return $false }
    if ($Request.ContentLength64 -gt 0) { return $true }
    if ($null -ne $Request.PSObject.Properties['HasEntityBody'] -and [bool]$Request.HasEntityBody) { return $true }
    return $false
}

function Read-KoseiRequestBodyText {
    param($Request, [int64]$MaxBytes = 209715200, [switch]$Binary)  # 200MB（base64込みのパケットPDFを許容）
    if ($Request.ContentLength64 -gt $MaxBytes) { throw (New-KoseiBodyTooLargeException -MaxBytes $MaxBytes) }
    $stream = $Request.InputStream
    if ($null -eq $stream) { return '' }
    $memory = New-Object System.IO.MemoryStream
    try {
        $buffer = New-Object byte[] 65536
        [int64]$total = 0
        while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $total += $read
            if ($total -gt $MaxBytes) { throw (New-KoseiBodyTooLargeException -MaxBytes $MaxBytes) }
            $memory.Write($buffer, 0, $read)
        }
        if ($Binary) { return ,$memory.ToArray() }
        if ($total -eq 0) { return '' }
        $memory.Position = 0
        $reader = New-Object System.IO.StreamReader($memory, [System.Text.Encoding]::UTF8, $true)
        try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally {
        $memory.Dispose()
    }
}

function Test-KoseiAllowedStaticRelativePath {
    param([Parameter(Mandatory=$true)][string]$RelativePath)
    $rel = $RelativePath.Replace('\', '/').TrimStart('/')
    if ([string]::IsNullOrWhiteSpace($rel)) { return $false }
    if ($rel -ieq 'index.html' -or $rel -ieq 'VERSION') { return $true }
    if ($rel -match '^js/[A-Za-z0-9_.-]+\.(?:mjs|js)$') { return $true }
    if ($rel -match '^css/[A-Za-z0-9_.-]+\.css$') { return $true }
    # 開発用ベンチマーク（Run-Benchmark.ps1 / Try-FullReview.ps1）が読む PDF 素材のみ許可（配布物には含まれない）
    if ($rel -match '^docs/benchmarks/(?:fixtures|real)/[A-Za-z0-9_.-]+\.pdf$') { return $true }
    return $false
}

function Resolve-KoseiStaticPath {
    param([Parameter(Mandatory=$true)][string]$UrlPath)
    $root = Get-KoseiRoot
    $rawPath = $UrlPath.Split('?')[0]
    $decoded = $rawPath
    try { $decoded = [System.Uri]::UnescapeDataString($rawPath) } catch { return $null }
    if ($decoded -match '[\x00-\x1f]') { return $null }
    if ([string]::IsNullOrWhiteSpace($decoded) -or $decoded -eq '/') { $decoded = '/index.html' }
    $relative = $decoded.TrimStart('/', '\')
    if ([string]::IsNullOrWhiteSpace($relative)) { $relative = 'index.html' }
    $segments = @($relative -split '[\\/]')
    if ($segments -contains '..' -or $segments -contains '.') { return $null }
    $candidate = $null
    try { $candidate = [System.IO.Path]::GetFullPath((Join-Path $root $relative)) } catch { return $null }
    $rootFull = [System.IO.Path]::GetFullPath($root)
    if (-not $rootFull.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $rootFull += [System.IO.Path]::DirectorySeparatorChar }
    if (-not $candidate.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
    $canonicalRel = $candidate.Substring($rootFull.Length).Replace('\', '/')
    if (-not (Test-KoseiAllowedStaticRelativePath -RelativePath $canonicalRel)) { return $null }
    return $candidate
}

# ---------------------------------------------------------------------
# ジョブ投入: JSONボディの受理とファイル保存
# ---------------------------------------------------------------------
function Get-KoseiPacketStageMetadata {
    param([Parameter(Mandatory=$true)]$Packet)
    $names = @($Packet.PSObject.Properties.Name)
    $nested = if ($names -contains 'stage' -and $null -ne $Packet.stage) { $Packet.stage } else { $null }
    $hasMetadata = ($names -contains 'stage_index' -or $names -contains 'stage_order' -or
        $names -contains 'stage_total' -or $names -contains 'stage_id' -or $names -contains 'stage_label' -or $null -ne $nested)
    $hasIndex = $names -contains 'stage_index'
    $hasOrder = $names -contains 'stage_order'
    $hasTotal = $names -contains 'stage_total'
    $rawIndex = if ($hasIndex) { $Packet.stage_index } else { $null }
    $rawOrder = if ($hasOrder) { $Packet.stage_order } else { $null }
    $rawTotal = if ($names -contains 'stage_total') { $Packet.stage_total } else { $null }
    $rawId = if ($names -contains 'stage_id') { $Packet.stage_id } else { $null }
    $rawLabel = if ($names -contains 'stage_label') { $Packet.stage_label } else { $null }
    if ($nested) {
        $nestedNames = @($nested.PSObject.Properties.Name)
        if ($null -eq $rawIndex -and $nestedNames -contains 'index') { $rawIndex = $nested.index; $hasIndex = $true }
        if ($null -eq $rawOrder -and $nestedNames -contains 'order') { $rawOrder = $nested.order; $hasOrder = $true }
        if ($null -eq $rawTotal -and $nestedNames -contains 'total') { $rawTotal = $nested.total; $hasTotal = $true }
        if ($null -eq $rawId -and $nestedNames -contains 'id') { $rawId = $nested.id }
        if ($null -eq $rawLabel -and $nestedNames -contains 'label') { $rawLabel = $nested.label }
    }
    $index = 1
    $order = 1
    $total = 1
    if ($hasMetadata) {
        if (-not ($hasIndex -or $hasOrder)) { throw 'staged packetにstage_index/stage_orderがありません。' }
        if (-not $hasTotal) { throw 'staged packetにstage_totalがありません。' }
        if ($hasIndex -and -not [int]::TryParse([string]$rawIndex, [ref]$index)) { throw 'stage_index が不正です。' }
        if ($hasOrder -and -not [int]::TryParse([string]$rawOrder, [ref]$order)) { throw 'stage_order が不正です。' }
        if ($hasIndex -and $hasOrder -and $index -ne $order) { throw 'stage_indexとstage_orderが一致しません。' }
        if (-not $hasIndex -and $hasOrder) { $index = $order }
        if ($hasTotal -and -not [int]::TryParse([string]$rawTotal, [ref]$total)) { throw 'stage_total が不正です。' }
        if ($index -lt 1 -or $index -gt 1000) { throw 'stage_index/stage_order は1以上1000以下で指定してください。' }
        if ($total -lt 1 -or $total -gt 1000 -or $total -lt $index) { throw 'stage_total が不正です。' }
    }
    $id = [string]$rawId
    if ($id.Length -gt 120) { $id = $id.Substring(0, 120) }
    $label = [string]$rawLabel
    if ($label.Length -gt 200) { $label = $label.Substring(0, 200) }
    return [ordered]@{
        has_metadata = $hasMetadata
        stage_metadata_present = $hasMetadata
        stage_index_present = $hasIndex
        stage_order_present = $hasOrder
        stage_total_present = $hasTotal
        stage_index  = $index
        stage_order  = $index
        stage_total  = $total
        stage_id     = $id
        stage_label  = $label
    }
}

# 画面側の伏字化（number-mask の verify）とは別に、明らかな金額・実績値の形だけをサーバーでも検査する。
# 年月日・条番号などの許可は画面側の規則に任せ、ここでは誤検出しない形（桁区切り・5桁以上・記号との密着）に限る。
function Test-KoseiMaskedPayloadText {
    param([AllowNull()][string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return $true }
    $folded = $Text.Normalize([System.Text.NormalizationForm]::FormKC)
    return -not ($folded -match '[0-9]{1,3}(?:,[0-9]{3})+(?![0-9])' -or $folded -match '(?<![0-9A-Za-z_])[0-9]{5,}(?![0-9A-Za-z_])' -or
        $folded -match '[0-9]⟦#' -or $folded -match '⟦#[A-Z]{3}⟧[0-9]')
}

function Save-KoseiIncomingJob {
    param([Parameter(Mandatory=$true)]$Body, [Parameter(Mandatory=$true)]$Settings)
    if ($null -eq $Body.packets) { throw 'packets がありません。' }
    # 送ってよいのは伏字済みテキストだけ。画面側の作りにかかわらず、ここでも原本ファイルと伏字漏れを止める（多層防御）。
    $attachMode = if ($Body.PSObject.Properties.Name -contains 'attach_mode') { [string]$Body.attach_mode } else { '' }
    if ($attachMode -and $attachMode -cne 'masked-text') { throw ("attach_mode '{0}' では送信できません。伏字済みテキスト（masked-text）だけを受け付けます。" -f $attachMode) }
    $packets = @($Body.packets)
    if ($packets.Count -eq 0) { throw 'packets が空です。' }
    $jobDirName = 'job-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
    $uploadsRoot = Get-KoseiSubDir 'uploads'
    $jobDir = Join-Path $uploadsRoot $jobDirName

    $saved = @()
    $cleanupPackets = @()
    $idx = 0
    try {
        New-Item -ItemType Directory -Path $jobDir -Force | Out-Null
        foreach ($p in $packets) {
        $idx++
        $packetId = [string]$p.packet_id
        if ([string]::IsNullOrWhiteSpace($packetId)) { $packetId = ('PACKET_{0:d3}' -f $idx) }
        $safeId = New-KoseiSafeFileName -FileName $packetId
        $cleanupPacket = [pscustomobject]@{ prompt_path=''; text_path=''; pdf_path='' }
        $cleanupPackets += $cleanupPacket
        $prompt = [string]$p.prompt
        if ([string]::IsNullOrWhiteSpace($prompt)) { throw ("packet {0}: prompt がありません。" -f $packetId) }
        if ([string]::IsNullOrWhiteSpace([string]$p.text)) { throw ("packet {0}: 伏字済みの本文がありません。" -f $packetId) }
        foreach ($payload in @($prompt, [string]$p.text, [string]$p.prompt_name, [string]$p.text_name)) {
            if (-not (Test-KoseiMaskedPayloadText -Text $payload)) { throw ("packet {0}: 数値を伏せきれていないため送信を中止しました。" -f $packetId) }
        }
        if ($prompt.Length -gt [int]$Settings.max_prompt_chars) {
            throw ("packet {0}: 依頼文が上限 {1} 文字を超えています。" -f $packetId, [int]$Settings.max_prompt_chars)
        }
        $promptName = [string]$p.prompt_name
        if ([string]::IsNullOrWhiteSpace($promptName)) { $promptName = 'PROMPT_' + $safeId + '.txt' }
        $promptPath = Join-Path $jobDir (New-KoseiSafeFileName -FileName $promptName)
        $cleanupPacket.prompt_path = $promptPath
        [System.IO.File]::WriteAllText($promptPath, $prompt, (New-Object System.Text.UTF8Encoding($true)))

        $textPath = ''
        if (-not [string]::IsNullOrWhiteSpace([string]$p.text)) {
            $textName = [string]$p.text_name
            if ([string]::IsNullOrWhiteSpace($textName)) { $textName = $safeId + '_TEXT.txt' }
            $textPath = Join-Path $jobDir (New-KoseiSafeFileName -FileName $textName)
            $cleanupPacket.text_path = $textPath
            [System.IO.File]::WriteAllText($textPath, [string]$p.text, (New-Object System.Text.UTF8Encoding($true)))
        }

        if (-not [string]::IsNullOrWhiteSpace([string]$p.pdf_base64)) {
            Write-KoseiLog ("原本ファイルは保存も送信もしません packet=" + $packetId) 'WARN'
        }

        # kind: 'proofread'(既定) | 'consistency'。has_ref: 比較資料(REF)を同梱したか。
        # どちらも pass スケジュールの決定に使う（§7.2 の分担）。未知値は既定へ寄せる。
        $kind = [string]$p.kind
        if (@('proofread', 'consistency') -notcontains $kind) { $kind = 'proofread' }
        # profile: 実行ごとに pass 構成を変えて測るための上書き。空なら settings の既定に従う。
        # 未知の値は握りつぶさず空にする（黙って別の構成で走ると測定が無意味になる）。
        $profile = [string]$p.profile
        if ($profile -and @('quick','standard','thorough','consistency','complement','consistency1','consistency2') -notcontains $profile) {
            Write-KoseiLog ("未知の profile '$profile' を無視します packet=$packetId") 'WARN'
            $profile = ''
        }
        $stage = Get-KoseiPacketStageMetadata -Packet $p
        $saved += @{
            packet_id    = $packetId
            prompt_path  = $promptPath
            pdf_path     = ''
            text_path    = $textPath
            # PS 5.1 では $null | ForEach-Object { [int]$_ } が @(0) を返す（target_pages 省略で page 0 が対象になり、
            # 正しい checked_pages:[1] が「対象外page」で拒否された）。ReviewJob と同じく正の整数だけを採る。
            target_pages = @($p.target_pages | ForEach-Object { $n=0; if ([int]::TryParse([string]$_,[ref]$n) -and $n -gt 0) { $n } })
            kind         = $kind
            has_ref      = [bool]$p.has_ref
            profile      = $profile
            stage_metadata_present = [bool]$stage.stage_metadata_present
            stage_index  = [int]$stage.stage_index
            stage_order  = [int]$stage.stage_order
            stage_total  = [int]$stage.stage_total
            stage_id     = [string]$stage.stage_id
            stage_label  = [string]$stage.stage_label
        }
        }
    # Save-KoseiIncomingJob has already stripped untrusted fields and copied the
    # normalized metadata.  Validate the complete submitted contract before the
    # caller starts any worker; a trailing/internal gap must never become an
    # implicit success barrier.
        $null = Test-KoseiSubmittedStageContract -Packets @($saved)
        return $saved
    } catch {
        try { Remove-KoseiUnregisteredJobInputs -Packets @($cleanupPackets) -UploadsRoot $uploadsRoot -UploadDirs @($jobDir) } catch {}
        throw
    }
}

# ---------------------------------------------------------------------
# pass統計CSV追記（計画書 §7.1 / §13.2）
#   固定schema・allowlist・数値範囲検証・CSVエスケープ・書込みlock・localhost限定。
# ---------------------------------------------------------------------
$script:KoseiPassStatLock = New-Object object

function Format-KoseiCsvField {
    param([string]$Value)
    $v = [string]$Value
    if ($v -match '[",\r\n]') { return '"' + ($v -replace '"', '""') + '"' }
    return $v
}

function Write-KoseiPassStat {
    param([Parameter(Mandatory=$true)]$Record)
    $lensAllow   = @('', 'broad', 'spelling', 'grammar', 'numbers', 'names', 'translation', 'structure', 'gap')
    $statusAllow = @('done', 'warning', 'error', 'skipped', 'restarted')
    $lens = [string]$Record.lens
    if ($lensAllow -notcontains $lens) { throw ("lens が不正です: {0}" -f $lens) }
    $status = [string]$Record.status
    if ($statusAllow -notcontains $status) { throw ("status が不正です: {0}" -f $status) }

    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $asInt = {
        param($v)
        $n = 0
        if (-not [int]::TryParse([string]$v, [ref]$n)) { throw ("数値フィールドが不正です: {0}" -f $v) }
        if ($n -lt 0 -or $n -gt 100000) { throw ("数値が範囲外です: {0}" -f $n) }
        return $n
    }
    $findingsNew  = & $asInt $Record.findings_new
    $findingsDup  = & $asInt $Record.findings_exact_dup
    $findingGroups = & $asInt $Record.finding_groups
    $pagesChecked = & $asInt $Record.pages_checked
    $elapsedMs    = & $asInt $Record.elapsed_ms
    $coverage = 0.0
    if (-not [double]::TryParse([string]$Record.coverage, [System.Globalization.NumberStyles]::Float, $inv, [ref]$coverage)) { $coverage = 0.0 }
    if ($coverage -lt 0) { $coverage = 0.0 }; if ($coverage -gt 1) { $coverage = 1.0 }

    $line = @(
        (Get-Date).ToString('s'),
        (Format-KoseiCsvField ([string]$Record.job_id)),
        (Format-KoseiCsvField ([string]$Record.packet_id)),
        (Format-KoseiCsvField ([string]$Record.pass_id)),
        $lens,
        $status,
        $findingsNew,
        $findingsDup,
        $findingGroups,
        $pagesChecked,
        $coverage.ToString($inv),
        $elapsedMs
    ) -join ','

    $path = Join-Path (Get-KoseiSubDir 'runtime') 'pass-stats.csv'
    # ⚠️ $script: の Monitor では**並列時に同期にならない**。ワーカーは runspace ごとに
    #    Server.ps1 を dot-source するので $script:KoseiPassStatLock は別インスタンスになる。
    #    ログと同じく名前付き Mutex で直列化する（Get-KoseiLogMutex と同型）。
    $mutex = New-Object System.Threading.Mutex($false, 'Local\PdfKoseiAssist.PassStat')
    $held = $false
    try {
        try { $held = $mutex.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $held = $true }
        if (-not (Test-Path -LiteralPath $path)) {
            Add-Content -LiteralPath $path -Encoding UTF8 -Value 'timestamp,job_id,packet_id,pass_id,lens,status,findings_new,findings_exact_dup,finding_groups,pages_checked,coverage,elapsed_ms'
        }
        Add-Content -LiteralPath $path -Encoding UTF8 -Value $line
    } finally {
        if ($held) { try { $null = $mutex.ReleaseMutex() } catch {} }
        $mutex.Dispose()
    }
}

# ---------------------------------------------------------------------
# ルーティング
# ---------------------------------------------------------------------
# 中止APIは即時に応答する一方、worker の停止と最後の checkpoint 確立には少し時間がかかる。
# ここで待たずに 409 を返すと、終了時に保持結果だけが残るため、最大30秒待つ。
function Acknowledge-KoseiCancelledShutdownCheckpoint {
    param([Parameter(Mandatory=$true)][string]$JobId, [string]$ChainId = '', [int]$TimeoutSeconds = 30)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        $state = Get-KoseiJobState -JobId $JobId
        if ($null -eq $state) { return $false }
        if ([bool]$state.shutdown_discard_approved -and -not [bool]$state.result_retained) { return $true }
        if (-not [bool]$state.cancel_requested) { return $false }
        if ([string]$state.mode -eq 'cancelled' -and (Test-KoseiRecoveryCheckpointReady -State $state)) {
            $stateChain = Get-KoseiStateRecoveryChainId -State $state
            if ($stateChain) {
                if ([string]::IsNullOrWhiteSpace($ChainId) -or $ChainId.ToLowerInvariant() -ne $stateChain) { return $false }
            } elseif (-not [string]::IsNullOrWhiteSpace($ChainId)) { return $false }
            return (Complete-KoseiCancelledResultDiscard -State $state)
        }
        if (@('done','error','needs_user_visibility') -contains [string]$state.mode) { return $false }
        Start-Sleep -Milliseconds 100
    } while ((Get-Date) -lt $deadline)
    return $false
}

. (Join-Path $PSScriptRoot 'DropFiles.ps1')
. (Join-Path $PSScriptRoot 'DropApi.ps1')

if ($null -eq $script:KoseiServerBackgroundHandles) { $script:KoseiServerBackgroundHandles = New-Object System.Collections.ArrayList }

function Clear-KoseiServerBackgroundHandles {
    param([switch]$ForceStop)
    foreach ($entry in @($script:KoseiServerBackgroundHandles.ToArray())) {
        if ($entry.Disposed) {
            $null = $script:KoseiServerBackgroundHandles.Remove($entry)
            continue
        }
        if ($entry.Async -and $entry.Async.IsCompleted) {
            try { $null = $entry.PowerShell.EndInvoke($entry.Async) } catch {
                try { Write-KoseiLog ('バックグラウンド処理終了時エラー: ' + $_.Exception.Message) 'WARN' } catch {}
            }
            try { $entry.PowerShell.Dispose() } catch {}
            $entry.Disposed = $true
            $null = $script:KoseiServerBackgroundHandles.Remove($entry)
        } elseif ($ForceStop) {
            try { $entry.PowerShell.Stop() } catch {}
            try { $entry.PowerShell.Dispose() } catch {}
            $entry.Disposed = $true
            $null = $script:KoseiServerBackgroundHandles.Remove($entry)
        }
    }
}

function Start-KoseiOpenCopilotAsync {
    param([Parameter(Mandatory=$true)]$Settings)
    Clear-KoseiServerBackgroundHandles
    $running = @($script:KoseiServerBackgroundHandles.ToArray() | Where-Object { $_.Kind -eq 'open-copilot' -and -not $_.Disposed -and $_.Async -and -not $_.Async.IsCompleted })
    if ($running.Count -gt 0) { return }
    $root = Get-KoseiRoot
    $ps = [powershell]::Create()
    $null = $ps.AddScript({
        param([string]$Root,$BridgeState)
        $ErrorActionPreference = 'Stop'
        try {
            . (Join-Path (Join-Path $Root 'src') 'Paths.ps1')
            Set-KoseiRoot -Root $Root
            . (Join-Path (Join-Path $Root 'src') 'Settings.ps1')
            . (Join-Path (Join-Path $Root 'src') 'CopilotClient.ps1')
            $script:KoseiBridgeState=$BridgeState
            $script:KoseiBridgeState.PublishSignin=$true
            $s = Get-KoseiSettings
            $null = Show-KoseiCopilotEdgeWindow -Settings $s
            while ($script:KoseiBridgeState.Signin -and !$script:KoseiBridgeState.Signin.Async.IsCompleted) { Start-Sleep -Milliseconds 200 }
            Complete-KoseiSignin
        } catch {
            try { Write-KoseiLog ('Copilot画面の表示に失敗しました: ' + $_.Exception.Message) 'WARN' } catch {}
        }
    }).AddArgument($root).AddArgument($script:KoseiBridgeState)
    $async = $ps.BeginInvoke()
    $null = $script:KoseiServerBackgroundHandles.Add([pscustomobject]@{ Kind = 'open-copilot'; PowerShell = $ps; Async = $async; Disposed = $false })
}

function Invoke-KoseiRoute {
    param($Context, $Settings, $ServerState)
    $request = $Context.Request
    $response = $Context.Response
    $method = $request.HttpMethod.ToUpperInvariant()
    $path = $request.Url.AbsolutePath

    if ($path.StartsWith('/api/drop/')) {
        $dropHostOk = $false
        try {
            $dropServerUri = [Uri]$ServerState.Url
            $dropHostOk = ($null -ne $request.RemoteEndPoint -and [System.Net.IPAddress]::IsLoopback($request.RemoteEndPoint.Address) -and
                (Test-KoseiAllowedHostHeader -Request $request -ServerUri $dropServerUri) -and
                (Test-KoseiAllowedSecFetchSite -Request $request))
        } catch { $dropHostOk = $false }
        if (-not $dropHostOk) {
            Send-KoseiJson -Response $response -StatusCode 403 -Object @{ error = 'Origin rejected' }
            return
        }
        Invoke-KoseiDropRoute $request $response $Settings $ServerState
        return
    }

    # --- ライフサイクル（旧サーバー互換） ---
    if ($path -eq '/__health') { Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true; app = 'pdf-kosei-assist'; version = (Get-KoseiAppVersion) }; return }
    if ($path -eq '/__heartbeat') {
        if (-not (Test-KoseiLocalMutationRequest -Request $request -ServerState $ServerState)) { Send-KoseiJson -Response $response -StatusCode 403 -Object @{ ok = $false; error = 'この端末の正規オリジンからの要求だけを受け付けます。' }; return }
        $ServerState.HasBrowserHeartbeat = $true
        $ServerState.LastHeartbeat = Get-Date
        $ServerState.CloseAt = $null
        $ServerState.CloseRequested = $false
        $ServerState.DeferredClose = $false
        $ServerState.DeferredCloseAt = $null
        Send-KoseiBytes -Response $response -StatusCode 204 -ContentType 'text/plain' -Body $null
        return
    }
    # 猶予はハートビート間隔(6秒)より長くする。2秒だと、タブを2つ開いていて片方を閉じただけで
    # 残ったタブのハートビートが届く前に停止してしまう（生きているタブごとアプリが落ちる）。
    # ハートビートを1回受ければ CloseAt は解除されるので、本当に全部閉じたときだけ止まる。
    if ($path -eq '/__page-closed') {
        if (-not (Test-KoseiLocalMutationRequest -Request $request -ServerState $ServerState)) { Send-KoseiJson -Response $response -StatusCode 403 -Object @{ ok = $false; error = 'この端末の正規オリジンからの要求だけを受け付けます。' }; return }
        $ServerState.CloseRequested = $true
        $ServerState.CloseAt = (Get-Date).AddSeconds(10)
        # A running review owns the process until it reaches a terminal state.
        # The browser may disappear, but it must not become the stage scheduler.
        # A terminal result whose import failed still owns a finite recovery
        # lease; an acknowledged result deliberately falls back to 10 seconds.
        $activeJob = if (Get-Command Get-KoseiActiveJobState -ErrorAction SilentlyContinue) { Get-KoseiActiveJobState } else { $null }
        $jobRunning = if (Get-Command Test-KoseiJobRunning -ErrorAction SilentlyContinue) { Test-KoseiJobRunning -State $activeJob } else { $false }
        $recoverable = if (Get-Command Get-KoseiRecoverableJobState -ErrorAction SilentlyContinue) { Get-KoseiRecoverableJobState } else { $null }
        $ServerState.DeferredClose = $jobRunning -or ($null -ne $recoverable)
        if ($ServerState.DeferredClose) { $ServerState.CloseAt = $null; $ServerState.DeferredCloseAt = $null }
        Send-KoseiBytes -Response $response -StatusCode 204 -ContentType 'text/plain' -Body $null
        return
    }
    if ($path -eq '/__shutdown') {
        if ($method -ne 'POST') {
            $response.Headers['Allow'] = 'POST'
            Send-KoseiJson -Response $response -StatusCode 405 -Object @{ ok = $false; error = '終了要求はPOSTで送信してください。' }
            return
        }
        if (-not (Test-KoseiLocalShutdownRequest -Request $request -ServerState $ServerState)) {
            Send-KoseiJson -Response $response -StatusCode 403 -Object @{ ok = $false; error = 'この端末からの終了要求だけを受け付けます。' }
            return
        }
        $shutdownBody = $null
        if (Test-KoseiRequestHasBody -Request $request) {
            try {
                $shutdownText = Read-KoseiRequestBodyText -Request $request -MaxBytes 65536
                if (-not [string]::IsNullOrWhiteSpace($shutdownText)) { $shutdownBody = $shutdownText | ConvertFrom-Json }
            } catch {
                $status = Get-KoseiExceptionHttpStatusCode -ErrorRecord $_ -Default 400
                $msg = if ($status -eq 413) { $_.Exception.Message } else { '終了要求のJSONが不正です。' }
                Send-KoseiJson -Response $response -StatusCode $status -Object @{ ok = $false; error = $msg }
                return
            }
        }
        # Never abandon a server-owned review or a retained recovery result.
        # The UI cancels first when the user explicitly confirms; this second
        # check closes the race between the confirmation and the request.
        $active = if (Get-Command Get-KoseiActiveJobState -ErrorAction SilentlyContinue) { Get-KoseiActiveJobState } else { $null }
        $jobRunning = if (Get-Command Test-KoseiJobRunning -ErrorAction SilentlyContinue) { Test-KoseiJobRunning -State $active } else { $false }
        if ($jobRunning) {
            Send-KoseiJson -Response $response -StatusCode 409 -Object @{ ok = $false; active_job = $true; error = '校正実行中のため終了できません。先に校正を中止するか、完了までお待ちください。' }
            return
        }
        # An explicit UI cancellation may discard only its own cancelled
        # checkpoint.  ReviewJob marks that state as shutdown_discard_approved
        # after the durable ack; unrelated retained results remain recoverable.
        $shutdownIntentJobId = if ($shutdownBody -and $shutdownBody.PSObject.Properties.Name -contains 'shutdown_intent_job_id') { [string]$shutdownBody.shutdown_intent_job_id } else { '' }
        $shutdownIntentChainId = if ($shutdownBody -and $shutdownBody.PSObject.Properties.Name -contains 'shutdown_intent_chain_id') {
            [string]$shutdownBody.shutdown_intent_chain_id
        } elseif ($shutdownBody -and $shutdownBody.PSObject.Properties.Name -contains 'chain_id') {
            [string]$shutdownBody.chain_id
        } else { '' }
        $shutdownIntentState = $null
        if ($shutdownIntentJobId) {
            if ($shutdownIntentJobId -notmatch '^[0-9a-fA-F]{32}$') {
                Send-KoseiJson -Response $response -StatusCode 409 -Object @{ ok = $false; shutdown_intent = $false; error = '終了破棄対象のジョブIDが不正です。' }
                return
            }
            $shutdownIntentState = if (Get-Command Get-KoseiJobState -ErrorAction SilentlyContinue) { Get-KoseiJobState -JobId $shutdownIntentJobId } else { $null }
            $stateChainId = if ($shutdownIntentState -and (Get-Command Get-KoseiStateRecoveryChainId -ErrorAction SilentlyContinue)) {
                [string](Get-KoseiStateRecoveryChainId -State $shutdownIntentState)
            } elseif ($shutdownIntentState) {
                [string]$shutdownIntentState.recovery_chain_id
            } else { '' }
            if ($stateChainId) { $stateChainId = $stateChainId.ToLowerInvariant() }
            $chainMismatch = if ($stateChainId) {
                [string]::IsNullOrWhiteSpace($shutdownIntentChainId) -or $shutdownIntentChainId.ToLowerInvariant() -ne $stateChainId
            } else {
                -not [string]::IsNullOrWhiteSpace($shutdownIntentChainId)
            }
            if ($null -eq $shutdownIntentState -or -not [bool]$shutdownIntentState.shutdown_discard_approved -or
                [string]$shutdownIntentState.mode -ne 'cancelled' -or -not [bool]$shutdownIntentState.cancel_requested -or
                [bool]$shutdownIntentState.result_retained -or $chainMismatch -or
                ((Get-Command Test-KoseiRecoveryChainHasActiveDescendant -ErrorAction SilentlyContinue) -and (Test-KoseiRecoveryChainHasActiveDescendant -State $shutdownIntentState))) {
                Send-KoseiJson -Response $response -StatusCode 409 -Object @{ ok = $false; shutdown_intent = $false; error = '確認済みの中止済みジョブだけを終了時に破棄できます。' }
                return
            }
        }
        $recoverable = if (Get-Command Get-KoseiRecoverableJobState -ErrorAction SilentlyContinue) { Get-KoseiRecoverableJobState } else { $null }
        if ($null -ne $recoverable -and $null -eq $shutdownIntentState) {
            Send-KoseiJson -Response $response -StatusCode 409 -Object @{ ok = $false; recoverable_job = $true; error = '再接続用の結果を保持中のため終了できません。結果の取り込み・確認を完了してから終了してください。' }
            return
        }
        $ServerState.ShouldStop = $true
        Write-KoseiLog '画面の終了ボタンから停止要求を受信' 'INFO'
        Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true; stopping = $true; message = 'サーバーを停止しています。'; shutdown_intent_job_id = $shutdownIntentJobId; preserved_recovery = ($null -ne $recoverable) }
        return
    }

    # --- API ---
    try {
        if ($method -ne 'GET' -and $method -ne 'HEAD') {
            if (-not (Test-KoseiLocalMutationRequest -Request $request -ServerState $ServerState)) {
                Send-KoseiJson -Response $response -StatusCode 403 -Object @{ ok = $false; error = 'この端末の正規オリジンからの要求だけを受け付けます。' }
                return
            }
        }
        if ($method -eq 'GET' -and $path -eq '/api/ready-state') {
            $warmup = Read-KoseiWarmupStatus
            # settings.json が壊れていると既定値で動き続けてしまう。画面に出せるよう同梱する。
            $settingsError = ''
            if (Get-Command Get-KoseiSettingsError -ErrorAction SilentlyContinue) { $settingsError = [string](Get-KoseiSettingsError) }
            $payload = @{}
            foreach ($prop in $warmup.PSObject.Properties) { $payload[$prop.Name] = $prop.Value }
            $payload['job_running'] = [bool](Test-KoseiJobRunning -State (Get-KoseiActiveJobState))
            $payload['settings_error'] = $settingsError
            Send-KoseiJson -Response $response -StatusCode 200 -Object $payload
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/open-copilot') {
            Start-KoseiOpenCopilotAsync -Settings $Settings
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true; async = $true }
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/show-copilot') {
            Start-KoseiOpenCopilotAsync -Settings $Settings
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true }
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/review/jobs') {
            Update-KoseiJobHandles
            $active = Get-KoseiActiveJobState
            if (Test-KoseiJobRunning -State $active) {
                Send-KoseiJson -Response $response -StatusCode 409 -Object @{ error = '別の校正ジョブが実行中です。' }
                return
            }
            # signin_required/error は即時に返す。preparing の完了待ちは単一スレッドの
            # HTTPハンドラを止めないよう、ジョブのバックグラウンドRunspace側で行う。
            $warmup = Read-KoseiWarmupStatus
            if ([string]$warmup.state -eq 'signin_required') {
                Send-KoseiJson -Response $response -StatusCode 428 -Object @{ error = 'Copilotへのサインインが必要です。[Copilot画面を表示]からサインインして、再実行してください。'; code = 'copilot_signin_required' }
                return
            }
            if ([string]$warmup.state -eq 'error') {
                Send-KoseiJson -Response $response -StatusCode 503 -Object @{ error = 'Copilot画面が準備できませんでした。[Copilot画面を表示]で状態を確認して、再実行してください。'; code = 'copilot_not_ready' }
                return
            }
            $bodyText = Read-KoseiRequestBodyText -Request $request
            $body = $bodyText | ConvertFrom-Json
            $chainId = if ($body.PSObject.Properties.Name -contains 'recovery_chain_id') { [string]$body.recovery_chain_id } else { '' }
            $parentJobId = if ($body.PSObject.Properties.Name -contains 'recovery_parent_job_id') { [string]$body.recovery_parent_job_id } else { '' }
            $ancestorJobIds = if ($body.PSObject.Properties.Name -contains 'recovery_ancestor_job_ids') { @(ConvertTo-KoseiRecoveryAncestorIdList -Value $body.recovery_ancestor_job_ids) } else { @() }
            $chainRequest = Get-KoseiRecoveryChainRequest -ChainId $chainId -ParentJobId $parentJobId -AncestorJobIds $ancestorJobIds
            if (-not $parentJobId -and @($chainRequest.ancestor_job_ids).Count) { throw '元ジョブのないretryにancestor metadataを指定できません。' }
            if (-not $parentJobId -and $chainId -and @($script:KoseiJobs.Values | Where-Object { (Get-KoseiStateRecoveryChainId -State $_) -eq $chainId.ToLowerInvariant() }).Count) { throw 'recovery_chain_id が既存ジョブと衝突しています。' }
            if ($parentJobId) {
                $parentState = Get-KoseiJobState -JobId $parentJobId
                $parentChainId = if ($parentState) { Get-KoseiStateRecoveryChainId -State $parentState } else { '' }
                if ($null -eq $parentState -or -not $parentChainId -or ($chainId -and $chainId.ToLowerInvariant() -ne $parentChainId) -or -not (Test-KoseiTerminalJobMode -State $parentState) -or -not [bool]$parentState.result_retained) {
                    throw 'retry元ジョブの結果保持が確認できません。'
                }
                $null = Assert-KoseiRecoveryParentCanSpawn -ParentState $parentState -ParentJobId $parentJobId -ChainId $chainId
            }
            $targetFileName = if ($body.PSObject.Properties.Name -contains 'target_file_name') { [string]$body.target_file_name } else { '' }
            $targetPageCount = 0
            if ($body.PSObject.Properties.Name -contains 'target_page_count') { [void][int]::TryParse([string]$body.target_page_count, [ref]$targetPageCount) }
            $targetPdfSha256 = if ($body.PSObject.Properties.Name -contains 'target_pdf_sha256') { [string]$body.target_pdf_sha256 } else { '' }
            $recoveryMetadata = if ($body.PSObject.Properties.Name -contains 'recovery_metadata') { $body.recovery_metadata } else { $null }
            # Verify source lineage before accepting any packet payload.  A retry
            # cannot use recovery_metadata to replace the parent hash/page count,
            # filename, or masking seed after uploads have been written.
            $null = Resolve-KoseiRecoverySourceBinding -TargetFileName $targetFileName -TargetPageCount $targetPageCount -TargetPdfSha256 $targetPdfSha256 -RecoveryMetadata $recoveryMetadata -ParentState $parentState
            $packets = Save-KoseiIncomingJob -Body $body -Settings $Settings
            try {
                $jobId = Start-KoseiReviewJob -Settings $Settings -Packets $packets -AttachMode 'masked-text' -TargetFileName $targetFileName -TargetPageCount $targetPageCount -TargetPdfSha256 $targetPdfSha256 -RecoveryMetadata $recoveryMetadata -RecoveryChainId $chainId -RecoveryParentJobId $parentJobId -RecoveryAncestorJobIds $ancestorJobIds
            } catch {
                # A concurrent retry can pass the route preflight and still be
                # rejected at Start-KoseiReviewJob's registration lock.  Do
                # not retain the just-saved sensitive input for a rejected job.
                try { Remove-KoseiUnregisteredJobInputs -Packets $packets -UploadsRoot (Get-KoseiSubDir 'uploads') } catch {}
                throw
            }
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ job_id = $jobId }
            return
        }
        if ($method -eq 'GET' -and $path -match '^/api/review/jobs/([0-9a-f]{32})$') {
            $state = Get-KoseiJobState -JobId $Matches[1]
            if ($null -eq $state -and $script:KoseiPendingRecovery -and [string]$script:KoseiPendingRecovery.id -eq $Matches[1]) { $state = $script:KoseiPendingRecovery }
            if ($null -eq $state) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = 'ジョブが見つかりません。' }; return }
            Send-KoseiJson -Response $response -StatusCode 200 -Object (ConvertTo-KoseiJobStatusObject -State $state)
            return
        }
        if ($method -eq 'GET' -and $path -match '^/api/review/jobs/([0-9a-f]{32})/result$') {
            $state = Get-KoseiJobState -JobId $Matches[1]
            if ($null -eq $state -and $script:KoseiPendingRecovery -and [string]$script:KoseiPendingRecovery.id -eq $Matches[1]) { $state = $script:KoseiPendingRecovery }
            if ($null -eq $state) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = 'ジョブが見つかりません。' }; return }
            Send-KoseiJson -Response $response -StatusCode 200 -Object (Get-KoseiJobResultObject -State $state)
            return
        }
        if ($method -eq 'GET' -and $path -eq '/api/review/recoverable/result') {
            $state = Get-KoseiRecoverableJobState
            if ($null -eq $state) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = '保持中の結果が見つかりません。' }; return }
            $result = Get-KoseiRecoveryChainResultObject -State $state
            if ($null -eq $result) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = '保持中の結果が検証できません。' }; return }
            Send-KoseiJson -Response $response -StatusCode 200 -Object $result
            return
        }
        if ($method -eq 'GET' -and $path -eq '/api/review/recoverable') {
            $state = Get-KoseiRecoverableJobState
            if ($null -eq $state) {
                Send-KoseiJson -Response $response -StatusCode 200 -Object @{ recoverable = $false }
                return
            }
            $payload = Get-KoseiRecoveryChainStatusObject -State $state
            if ($null -eq $payload) { Send-KoseiJson -Response $response -StatusCode 200 -Object @{ recoverable = $false }; return }
            $payload['recoverable'] = $true
            $payload['result_url'] = '/api/review/recoverable/result'
            Send-KoseiJson -Response $response -StatusCode 200 -Object $payload
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/review/recoverable/ack') {
            $ackBody = $null
            if (Test-KoseiRequestHasBody -Request $request) {
                $ackText = Read-KoseiRequestBodyText -Request $request -MaxBytes 65536
                if (-not [string]::IsNullOrWhiteSpace($ackText)) { $ackBody = $ackText | ConvertFrom-Json }
            }
            $ackRecoverable = if (-not ($ackBody -and $ackBody.PSObject.Properties.Name -contains 'job_id')) { Get-KoseiRecoverableJobState } else { $null }
            $ackJobId = if ($ackBody -and $ackBody.PSObject.Properties.Name -contains 'job_id') { [string]$ackBody.job_id } elseif ($ackRecoverable) { [string]$ackRecoverable.id } else { '' }
            $ackChainId = if ($ackBody -and $ackBody.PSObject.Properties.Name -contains 'chain_id') { [string]$ackBody.chain_id } else { '' }
            try { $ok = Acknowledge-KoseiJobResult -JobId $ackJobId -ChainId $ackChainId } catch {
                if ($_.Exception.Message -like '*保持確立*') { Send-KoseiJson -Response $response -StatusCode 409 -Object @{ error = $_.Exception.Message; code = 'recovery_not_ready' }; return }
                throw
            }
            if (-not $ok) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = '保持中の結果が見つかりません。' }; return }
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true; acknowledged = $true }
            return
        }
        if ($method -eq 'POST' -and $path -match '^/api/review/jobs/([0-9a-f]{32})/ack$') {
            $ackBody = $null
            if (Test-KoseiRequestHasBody -Request $request) {
                $ackText = Read-KoseiRequestBodyText -Request $request -MaxBytes 65536
                if (-not [string]::IsNullOrWhiteSpace($ackText)) { $ackBody = $ackText | ConvertFrom-Json }
            }
            $ackJobId = [string]$Matches[1]
            $ackChainId = if ($ackBody -and $ackBody.PSObject.Properties.Name -contains 'chain_id') { [string]$ackBody.chain_id } else { '' }
            $discardCancelledOnly = [bool]($ackBody -and $ackBody.PSObject.Properties.Name -contains 'discard_cancelled_only' -and $ackBody.discard_cancelled_only -eq $true)
            try {
                if ($discardCancelledOnly) {
                    $ok = Acknowledge-KoseiCancelledShutdownCheckpoint -JobId $ackJobId -ChainId $ackChainId
                } else {
                    $ok = Acknowledge-KoseiJobResult -JobId $ackJobId -ChainId $ackChainId
                }
            } catch {
                if ($_.Exception.Message -like '*保持確立*') { Send-KoseiJson -Response $response -StatusCode 409 -Object @{ error = $_.Exception.Message; code = 'recovery_not_ready' }; return }
                throw
            }
            if (-not $ok) {
                if ($discardCancelledOnly) {
                    Send-KoseiJson -Response $response -StatusCode 409 -Object @{ ok = $false; shutdown_discard = $false; error = '確認済みの中止済みジョブだけを終了時に破棄できます。' }
                    return
                }
                Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = '保持中の結果が見つかりません。' }
                return
            }
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true; acknowledged = $true; job_id = $ackJobId; chain_id = $ackChainId; discard_cancelled_only = $discardCancelledOnly }
            return
        }
        if ($method -eq 'GET' -and $path -match '^/api/review/jobs/([0-9a-f]{32})/audit$') {
            $manifest = Get-KoseiAuditManifest -JobId $Matches[1]
            if ($null -eq $manifest) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = '監査manifestが見つかりません。' }; return }
            Send-KoseiJson -Response $response -StatusCode 200 -Object $manifest
            return
        }
        if ($method -eq 'POST' -and $path -match '^/api/review/jobs/([0-9a-f]{32})/purge$') {
            $jobId = [string]$Matches[1]
            $state = Get-KoseiJobState -JobId $jobId
            if ($state -and [bool]$state.result_retained -and -not [bool]$state.recovery_acknowledged) {
                Send-KoseiJson -Response $response -StatusCode 409 -Object @{ ok = $false; error = '先に結果の取り込みACKを完了してください。' }; return
            }
            if (-not (Get-KoseiAuditManifest -JobId $jobId)) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ ok = $false; error = '監査manifestが見つかりません。' }; return }
            $removed = Remove-KoseiJobAuditArtifacts -JobId $jobId
            if (-not $removed) { Send-KoseiJson -Response $response -StatusCode 500 -Object @{ ok = $false; error = '監査manifestを削除できませんでした。' }; return }
            if ($state) {
                $state.audit_retained = $false
                $state.audit_purged_at = (Get-Date).ToString('o')
                try { Write-KoseiJobJournal -State $state } catch {}
            }
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true; purged = $true; job_id = $jobId }
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/review/cancel') {
            $active = Get-KoseiActiveJobState
            if ($null -eq $active) { Send-KoseiJson -Response $response -StatusCode 404 -Object @{ error = '実行中のジョブがありません。' }; return }
            $null = Stop-KoseiJob -JobId ([string]$active.id)
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true }
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/review/pass-stats') {
            if (-not $request.IsLocal) { Send-KoseiJson -Response $response -StatusCode 403 -Object @{ error = 'localhost限定です。' }; return }
            $bodyText = Read-KoseiRequestBodyText -Request $request -MaxBytes 65536
            $rec = $bodyText | ConvertFrom-Json
            Write-KoseiPassStat -Record $rec
            Send-KoseiJson -Response $response -StatusCode 200 -Object @{ ok = $true }
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/pdf/session') {
            $bytes = Read-KoseiRequestBodyText -Request $request -Binary
            $expected = Get-KoseiRequestHeaderInfo $request 'X-Pdf-Sha256'
            if (!$bytes.Length -or ($expected.Present -and $expected.Value -notmatch '^[0-9a-f]{64}$')) {
                Send-KoseiJson $response 400 @{ok=$false;code='invalid_pdf_request'}
                return
            }
            try { $info = Register-KoseiPdfSession -Bytes $bytes -ExpectedSha256 $expected.Value }
            catch {
                if ($_.Exception.Message -eq 'sha256_mismatch') { Send-KoseiJson $response 400 @{ok=$false;code='sha256_mismatch'} }
                else { Send-KoseiJson $response 422 @{ok=$false;code='pdf_unreadable';message='PDFを開けませんでした。'} }
                return
            }
            Send-KoseiJson $response 200 $info
            return
        }
        if ($method -eq 'POST' -and $path -eq '/api/pdf/render') {
            $body = Read-KoseiRequestBodyText -Request $request -MaxBytes 65536 | ConvertFrom-Json
            $width = 1600
            if ($body.PSObject.Properties['destinationWidth']) { $width = [int][Math]::Min(4096.0,[Math]::Max(64.0,[double]$body.destinationWidth)) }
            $format = 'png'
            if ($body.PSObject.Properties['format'] -and $body.format -in 'jpg','jpeg') { $format = 'jpeg' }
            if (!$body.PSObject.Properties['pageNumber'] -or [string]$body.pageNumber -notmatch '^[0-9]{1,9}$') {
                Send-KoseiJson $response 400 @{ok=$false;code='invalid_page'}
                return
            }
            try { $image = Invoke-KoseiPdfPageRender $body.sha256 $body.pageNumber $width $format }
            catch {
                if ($_.Exception.Message -eq 'pdf_session_not_found') { Send-KoseiJson $response 404 @{ok=$false;code='pdf_session_not_found'} }
                elseif ($_.Exception.Message -eq 'invalid_page') { Send-KoseiJson $response 400 @{ok=$false;code='invalid_page'} }
                else { throw }
                return
            }
            Send-KoseiBytes $response 200 "image/$format" $image
            return
        }
    } catch {
        $errorStatus = Get-KoseiExceptionHttpStatusCode -ErrorRecord $_ -Default 400
        Write-KoseiLog ("APIエラー " + $method + ' ' + $path + ': ' + $_.Exception.Message) 'ERROR'
        Send-KoseiJson -Response $response -StatusCode $errorStatus -Object @{ error = $_.Exception.Message }
        return
    }

    # --- 静的配信 ---
    if ($method -ne 'GET' -and $method -ne 'HEAD') {
        Send-KoseiText -Response $response -StatusCode 405 -Text 'Method Not Allowed'
        return
    }
    $filePath = Resolve-KoseiStaticPath -UrlPath $path
    if ($null -eq $filePath) { Send-KoseiText -Response $response -StatusCode 403 -Text 'Forbidden'; return }
    if (Test-Path -LiteralPath $filePath -PathType Container) { $filePath = Join-Path $filePath 'index.html' }
    if (!(Test-Path -LiteralPath $filePath -PathType Leaf)) { Send-KoseiText -Response $response -StatusCode 404 -Text 'Not found'; return }
    $bytes = [System.IO.File]::ReadAllBytes($filePath)
    if ($method -eq 'HEAD') { $bytes = New-Object byte[] 0 }
    Send-KoseiBytes -Response $response -StatusCode 200 -ContentType (Get-KoseiContentType -Path $filePath) -Body $bytes
}

# ---------------------------------------------------------------------
# サーバー本体
# ---------------------------------------------------------------------
function Start-KoseiServer {
    param(
        [Parameter(Mandatory=$true)]$Settings,
        [switch]$NoAutoShutdown,
        [object[]]$BackgroundHandles = @()
    )
    foreach ($bgHandle in @($BackgroundHandles)) {
        if ($null -ne $bgHandle) { $null = $script:KoseiServerBackgroundHandles.Add($bgHandle) }
    }
    $listener = $null
    $boundUrl = ''
    foreach ($port in @($Settings.server_ports)) {
        try {
            $l = [System.Net.HttpListener]::new()
            $prefix = 'http://127.0.0.1:' + [int]$port + '/'
            $l.Prefixes.Add($prefix)
            $l.Start()
            $listener = $l
            $boundUrl = $prefix
            break
        } catch {
            try { if ($l) { $l.Close() } } catch {}
        }
    }
    if ($null -eq $listener) { throw ('サーバーポートを確保できませんでした: ' + (@($Settings.server_ports) -join ',')) }

    # URL・PID・起動ログは利用者ごとの場所に書く（アプリのフォルダは共有フォルダからの写しで、読み取り専用のこともある）。
    $urlFile = Get-KoseiLocalAppUrlPath
    $pidFile = Join-Path (Get-KoseiSubDir 'runtime') 'local-app.pid'
    try { Set-Content -LiteralPath $urlFile -Encoding ASCII -Value $boundUrl } catch {}
    try { Add-Content -LiteralPath (Get-KoseiStartupLogPath) -Encoding UTF8 -Value ('[' + (Get-Date).ToString('s') + '] server ready: ' + $boundUrl) } catch {}
    try { Set-Content -LiteralPath $pidFile -Encoding ASCII -Value $PID } catch {}
    Write-KoseiLog ("サーバー起動 " + $boundUrl) 'INFO'
    Write-Host ("PDF校正アシスト サーバー起動: " + $boundUrl)
    Write-Host '停止するには Ctrl+C を押してください。'

    $serverState = @{
        HasBrowserHeartbeat = $false
        LastHeartbeat       = Get-Date
        CloseAt             = $null
        CloseRequested      = $false
        DeferredClose       = $false
        DeferredCloseAt     = $null
        ShouldStop          = $false
        StartedAt           = Get-Date
        Url                 = $boundUrl
    }
    $heartbeatTimeoutSec = 3600
    $noBrowserTimeoutSec = 600
    $terminalRecoveryGraceSec = 1800

    try {
        while (-not $serverState.ShouldStop) {
            $task = $listener.GetContextAsync()
            while (-not $task.Wait(200)) {
                if ($serverState.ShouldStop) { break }
                Clear-KoseiServerBackgroundHandles
                if (Get-Command Update-KoseiJobHandles -ErrorAction SilentlyContinue) { Update-KoseiJobHandles }
                if (Get-Command Try-KoseiResumeInterruptedJob -ErrorAction SilentlyContinue) { $null = Try-KoseiResumeInterruptedJob -Settings $Settings }
                if (Get-Command Invoke-KoseiRetainedRecoverySweep -ErrorAction SilentlyContinue) { $null = Invoke-KoseiRetainedRecoverySweep -Settings $Settings }
                if (-not $NoAutoShutdown) {
                    $now = Get-Date
                    # Automatic shutdown is never allowed to interrupt the
                    # server-owned review worker, including heartbeat and
                    # no-browser timeout paths.  Evaluate this before each
                    # stop condition so a tab may disappear safely.
                    $activeJob = if (Get-Command Get-KoseiActiveJobState -ErrorAction SilentlyContinue) { Get-KoseiActiveJobState } else { $null }
                    $jobRunning = if (Get-Command Test-KoseiJobRunning -ErrorAction SilentlyContinue) { Test-KoseiJobRunning -State $activeJob } else { $false }
                    $recoverable = if (Get-Command Get-KoseiRecoverableJobState -ErrorAction SilentlyContinue) { Get-KoseiRecoverableJobState } else { $null }
                    $jobNeedsRecoveryLease = $jobRunning -or ($null -ne $recoverable)
                    if (-not $jobNeedsRecoveryLease -and -not $serverState.HasBrowserHeartbeat -and (($now - $serverState.StartedAt).TotalSeconds -gt $noBrowserTimeoutSec)) {
                        Write-KoseiLog 'ブラウザ未接続タイムアウトのため停止' 'INFO'; $serverState.ShouldStop = $true; break
                    }
                    if (-not $jobNeedsRecoveryLease -and $serverState.HasBrowserHeartbeat -and (($now - $serverState.LastHeartbeat).TotalSeconds -gt $heartbeatTimeoutSec)) {
                        Write-KoseiLog 'ハートビート断のため停止' 'INFO'; $serverState.ShouldStop = $true; break
                    }
                    if ($serverState.CloseRequested -and $null -ne $serverState.CloseAt -and $now -ge $serverState.CloseAt) {
                        $activeJob = if (Get-Command Get-KoseiActiveJobState -ErrorAction SilentlyContinue) { Get-KoseiActiveJobState } else { $null }
                        $jobRunning = if (Get-Command Test-KoseiJobRunning -ErrorAction SilentlyContinue) { Test-KoseiJobRunning -State $activeJob } else { $false }
                        $recoverable = if (Get-Command Get-KoseiRecoverableJobState -ErrorAction SilentlyContinue) { Get-KoseiRecoverableJobState } else { $null }
                        if ($jobRunning -or ($null -ne $recoverable)) {
                            # Keep polling the server-owned worker.  There is no
                            # 10-second close grace while a job/recovery lease is active.
                            $serverState.DeferredClose = $true
                            $serverState.CloseAt = $null
                            $serverState.DeferredCloseAt = $null
                            Write-KoseiLog (if ($jobRunning) { 'タブ閉鎖後も実行中ジョブを継続します' } else { 'タブ閉鎖後も結果保持のため復元猶予を継続します' }) 'INFO'
                        } else {
                            Write-KoseiLog 'タブ閉鎖検知のため停止' 'INFO'; $serverState.ShouldStop = $true; break
                        }
                    }
                    if ($serverState.DeferredClose) {
                        $activeJob = if (Get-Command Get-KoseiActiveJobState -ErrorAction SilentlyContinue) { Get-KoseiActiveJobState } else { $null }
                        $jobRunning = if (Get-Command Test-KoseiJobRunning -ErrorAction SilentlyContinue) { Test-KoseiJobRunning -State $activeJob } else { $false }
                        if (-not $jobRunning) {
                            if ($null -eq $serverState.DeferredCloseAt) {
                                $serverState.DeferredCloseAt = $now.AddSeconds($terminalRecoveryGraceSec)
                                Write-KoseiLog 'タブ閉鎖後のジョブ結果を保持します' 'INFO'
                            } elseif ($now -ge $serverState.DeferredCloseAt) {
                                Write-KoseiLog 'タブ閉鎖後の結果保持期限を過ぎたため停止' 'INFO'; $serverState.ShouldStop = $true; break
                            }
                        }
                    }
                }
            }
            if ($serverState.ShouldStop) { break }
            $context = $task.GetAwaiter().GetResult()
            try {
                Invoke-KoseiRoute -Context $context -Settings $Settings -ServerState $serverState
            } catch {
                Write-KoseiLog ("リクエスト処理エラー: " + $_.Exception.Message) 'ERROR'
                try { Send-KoseiText -Response $context.Response -StatusCode 500 -Text $_.Exception.Message } catch {}
            }
        }
    } finally {
        Clear-KoseiPdfSessions
        try { Clear-KoseiServerBackgroundHandles -ForceStop } catch {}
        try { $listener.Stop(); $listener.Close() } catch {}
        try { Remove-Item -LiteralPath $urlFile -Force -ErrorAction SilentlyContinue } catch {}
        try { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue } catch {}
        Write-KoseiLog 'サーバー停止' 'INFO'
    }
}
