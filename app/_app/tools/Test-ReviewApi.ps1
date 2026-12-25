param(
    # サーバーURL。省略時は %USERPROFILE%\.pdf-kosei-ps\runtime\local-app.url から読む
    [string]$ServerUrl = '',
    [int]$PollTimeoutSeconds = 720
)

# =====================================================================
# Test-ReviewApi.ps1 — Phase 1 エンドツーエンド検証
#
# サーバーAPI経由で1パケットの校正ジョブを投入し、
# 添付 → 依頼文送信 → Copilot回答待機 → JSON取得 までを検証する。
# 依頼文は「決まった形のJSONを返すだけ」の最小プロンプト（校正はしない）。
#
# 実行手順:
#   1) PDF校正アシスト起動.vbs（または Start-KoseiAssist.ps1）でサーバー起動
#   2) powershell -ExecutionPolicy Bypass -File .\tools\Test-ReviewApi.ps1
# =====================================================================

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$here = $PSScriptRoot
$appRoot = Split-Path -Parent $here
$Stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')

if ([string]::IsNullOrWhiteSpace($ServerUrl)) {
    . (Join-Path (Join-Path $appRoot 'src') 'Paths.ps1')
    $urlFile = Get-KoseiLocalAppUrlPath
    if (!(Test-Path -LiteralPath $urlFile -PathType Leaf)) {
        throw 'サーバーURLが不明です。先に Start-KoseiAssist.ps1 でサーバーを起動するか、-ServerUrl を指定してください。'
    }
    $ServerUrl = (Get-Content -LiteralPath $urlFile -TotalCount 1).Trim()
}
$ServerUrl = $ServerUrl.TrimEnd('/')
Write-Host ("サーバー: " + $ServerUrl)

# ---- 合成の伏字済みテキスト（送信できるのは masked-text だけ） ----
$textBody = "【P.1】`nPDF Kosei API Test`n売上高は ⟦#ABC⟧ です。`n"

# ---- 最小プロンプト（回答形式と終端マーカーの検証のみ） ----
$prompt = @"
これは校正アプリの接続テストです。添付ファイルの内容確認は最小限で構いません。
次のJSONだけを返し、直後に単独行で KOSEI_END と出力してください。
説明文・Markdownコードフェンスは不要です。

{
  "findings": [],
  "no_findings_reason": "connection test: 添付ファイル名を1つ書く",
  "checked_page_summaries": [ { "page": 1, "status": "checked", "note": "api test" } ]
}
"@

# ---- ジョブ投入 ----
$body = @{ 
    attach_mode = 'masked-text'
    packets = @(@{
        packet_id = 'APITEST_001'
        prompt    = $prompt
        text      = $textBody
        text_name = ("APITEST_{0}_TEXT.txt" -f $Stamp)
    })
} | ConvertTo-Json -Depth 10

Write-Host '--- ジョブ投入 POST /api/review/jobs ---'
$resp = Invoke-RestMethod -UseBasicParsing -Method Post -Uri ($ServerUrl + '/api/review/jobs') -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
$jobId = [string]$resp.job_id
if ([string]::IsNullOrWhiteSpace($jobId)) { throw ('job_id を取得できませんでした: ' + ($resp | ConvertTo-Json -Compress)) }
Write-Host ("job_id: " + $jobId)

# ---- ポーリング ----
$deadline = (Get-Date).AddSeconds($PollTimeoutSeconds)
$lastPhase = ''
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    $st = Invoke-RestMethod -UseBasicParsing -Uri ($ServerUrl + '/api/review/jobs/' + $jobId)
    $phaseLine = ('mode={0} phase={1} done={2}/{3}' -f $st.mode, $st.phase, $st.packets_done, $st.packets_total)
    if ($phaseLine -ne $lastPhase) { Write-Host ('     ' + (Get-Date).ToString('HH:mm:ss') + ' ' + $phaseLine); $lastPhase = $phaseLine }
    if (@('done','error','cancelled') -contains [string]$st.mode) { break }
}

# ---- 結果取得 ----
Write-Host '--- 結果 GET /api/review/jobs/{id}/result ---'
$result = Invoke-RestMethod -UseBasicParsing -Uri ($ServerUrl + '/api/review/jobs/' + $jobId + '/result')
$pk = @($result.packets)[0]
Write-Host ("packet: {0} status={1} completed_by={2}" -f $pk.packet_id, $pk.status, $pk.completed_by)
if ($pk.error) { Write-Host ("error: " + $pk.error) }
Write-Host '--- raw_answer ---'
Write-Host ([string]$pk.raw_answer)
Write-Host '------------------'

$ok = $false
if ([string]$pk.status -eq 'done') {
    try {
        $ans = ([string]$pk.raw_answer) | ConvertFrom-Json
        if ($ans.PSObject.Properties.Name -contains 'findings') { $ok = $true }
    } catch {}
}
if ($ok) {
    Write-Host ''
    Write-Host '結論: PASS — 添付→送信→回答待機→JSON抽出→取得 の全チェーンが成立しました。'
    exit 0
} else {
    Write-Host ''
    Write-Host '結論: FAIL — %USERPROFILE%\.pdf-kosei-ps\logs\pdf-kosei.log を確認してください。'
    exit 1
}
