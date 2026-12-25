#Requires -Version 5.1
# 以前の版の settings.json に並列数や別の添付方式が残っていても、常に1件ずつ・伏字テキストだけで動くこと。
$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot
function Assert-Kosei([bool]$Condition,[string]$Message) { if (!$Condition) { throw $Message } }
function Get-FunctionText([string]$File,[string]$Name) {
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $appRoot $File),[ref]$null,[ref]$errors)
    $found = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $Name },$true)
    if (!$found) { throw "$Name was not found in $File" }
    return $found.Extent.Text
}
$temp = Join-Path ([IO.Path]::GetTempPath()) ('kosei-serial-' + [guid]::NewGuid().ToString('N'))
$config = Join-Path $temp 'config'
$settingsPath = Join-Path $config 'settings.json'
$null = [IO.Directory]::CreateDirectory($config)
try {
    function Get-KoseiRoot { return $temp }
    function Write-KoseiLog { param([string]$Message,[string]$Level) }
    . (Join-Path $appRoot 'src/Settings.ps1')
    Assert-Kosei ((Get-KoseiSettings).review_max_workers -eq 1) '既定が1ではありません。'
    foreach ($value in '4','8','"4"','0','-1','null','"many"') {
        foreach ($mode in 'pdf','text','masked-text','') {
            [IO.File]::WriteAllText($settingsPath,('{"review_max_workers":' + $value + ',"copilot_attach_mode":"' + $mode + '","request_timeout":77}'))
            $settings = Get-KoseiSettings
            Assert-Kosei ($settings.review_max_workers -eq 1) "review_max_workers=$value が1になりません。"
            Assert-Kosei ($settings.copilot_attach_mode -ceq 'masked-text') "copilot_attach_mode=$mode が伏字テキストになりません。"
            Assert-Kosei ([int]$settings.request_timeout -eq 77) 'ほかの設定まで失われています。'
        }
    }
    $forced = [pscustomobject](Get-KoseiDefaultSettings); $forced.review_max_workers = 4
    Assert-Kosei ((Get-KoseiValidatedReviewFlags -Settings $forced).review_max_workers -eq 1) '直接渡した4が1になりません。'
    $template = [IO.File]::ReadAllText((Join-Path $appRoot 'config/settings.template.json')) | ConvertFrom-Json
    Assert-Kosei ([int]$template.review_max_workers -eq 1) 'settings.template.json が1ではありません。'

    # ブリッジへの接続は、枠も事前準備のタブも1つ。
    $client = [IO.File]::ReadAllText((Join-Path $appRoot 'src/CopilotClient.ps1'),[Text.Encoding]::UTF8)
    $connects = @([regex]::Matches($client,'(?m)^[^#\r\n]*Connect-CopilotBridge\s[^\r\n]*'))
    Assert-Kosei ($connects.Count -ge 1 -and !@($connects | Where-Object { $_.Value -notmatch '-PoolSize 1\b' }).Count) 'PoolSize 1 で接続していません。'
    $warm = @([regex]::Matches($client,'-TargetReadyTabs\s+(\S+?)[\s}]'))
    Assert-Kosei ($warm.Count -ge 1 -and !@($warm | Where-Object { $_.Groups[1].Value -ne '1' }).Count) '事前に準備するタブが1つではありません。'
    # 依頼を進めるのは、いつも1つの実行枠だけ。
    $review = [IO.File]::ReadAllText((Join-Path $appRoot 'src/ReviewJob.ps1'),[Text.Encoding]::UTF8)
    Assert-Kosei (@([regex]::Matches($review,'AddScript\(\$packetWorker\)')).Count -eq 1) '依頼を進める実行枠が1つではありません。'
    Assert-Kosei ($review -notmatch 'CreateRunspacePool') '並列実行の仕組みが残っています。'

    # 画面側がどう作っても、伏字でないテキストは本体が受け付けない。
    . ([scriptblock]::Create((Get-FunctionText 'src/Server.ps1' 'Test-KoseiMaskedPayloadText')))
    $open = [string][char]0x27E6; $close = [string][char]0x27E7
    foreach ($bad in '売上高は1,234円','番号 9876543','全角 ９８７６５',"1$open#ABC$close","$open#ABC${close}9") { Assert-Kosei (!(Test-KoseiMaskedPayloadText $bad)) "伏字でない文を通しています: $bad" }
    foreach ($good in "2026年4月1日の売上高は$open#ABC${close}百万円",'KOSEI_P001 第3条','') { Assert-Kosei (Test-KoseiMaskedPayloadText $good) "伏字済みの文を止めています: $good" }
    Write-Host 'PASS SerialSettings'
} finally {
    [IO.File]::Delete($settingsPath)
    foreach ($directory in $config,$temp) { if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete($directory) } }
}
