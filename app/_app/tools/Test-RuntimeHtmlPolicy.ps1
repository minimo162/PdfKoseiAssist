#Requires -Version 5.1
# 配信時に index.html を書き換える仕組み（v95 までの RuntimeHtmlPolicy / RuntimeReviewFixes）を使わないことを確かめる。
# 中止・再接続の処理は src/ReviewJob.ps1 と src/Server.ps1 の本体に入れてある。
$ErrorActionPreference = 'Stop'

$appRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$srcRoot = Join-Path $appRoot 'src'

function Assert-KoseiTest {
    param([Parameter(Mandatory=$true)][bool]$Condition, [Parameter(Mandatory=$true)][string]$Message)
    if (-not $Condition) { throw $Message }
}

# 1. 起動経路のどのファイルも、以前の実行時差し替えを読み込まない。
$retired = @('RuntimeHtmlPolicy.ps1', 'RuntimeReviewFixes.ps1')
foreach ($file in @(Get-ChildItem -LiteralPath $srcRoot -Filter '*.ps1' -File | Where-Object { $retired -notcontains $_.Name })) {
    $text = [System.IO.File]::ReadAllText($file.FullName, [System.Text.Encoding]::UTF8)
    Assert-KoseiTest ($text -notmatch 'RuntimeHtmlPolicy|RuntimeReviewFixes|runtime-html-policy|cancel-review-ux') ($file.Name + ' が廃止した実行時差し替えを参照しています。')
}

# 2. 本体を読み込んでも、送信関数・ジョブ関数は差し替えられず、1つの実装だけが使われる。
. (Join-Path $srcRoot 'Paths.ps1')
. (Join-Path $srcRoot 'ReviewJob.ps1')
foreach ($name in @('Stop-KoseiJob', 'Get-KoseiJobState', 'Get-KoseiRecoverableJobState', 'Complete-KoseiCancelledResultDiscard')) {
    $command = Get-Command -Name $name -ErrorAction Stop
    Assert-KoseiTest ($command.CommandType -eq [System.Management.Automation.CommandTypes]::Function) ($name + ' が別名で差し替えられています。')
    Assert-KoseiTest ($command.Definition -notmatch 'Runtime\b') ($name + ' が廃止した実装へ渡しています。')
}
Assert-KoseiTest ($null -eq (Get-Alias -Name 'Send-KoseiBytes' -ErrorAction SilentlyContinue)) 'Send-KoseiBytes が別名で差し替えられています。'

# 3. 配信する index.html は、ファイルの内容そのまま（送信関数は本文を変えない）。
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $srcRoot 'Server.ps1'), [ref]$tokens, [ref]$errors)
$sender = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Send-KoseiBytes' }, $true)
Assert-KoseiTest ($null -ne $sender) 'Send-KoseiBytes が Server.ps1 にありません。'
. ([scriptblock]::Create($sender.Extent.Text))
$raw = [System.IO.File]::ReadAllBytes((Join-Path $appRoot 'index.html'))
$stream = New-Object System.IO.MemoryStream
$response = [pscustomobject]@{ StatusCode = 0; ContentType = ''; Headers = @{}; ContentLength64 = [long]0; OutputStream = $stream; KeepAlive = $true; SendChunked = $false }
Send-KoseiBytes -Response $response -StatusCode 200 -ContentType 'text/html; charset=utf-8' -Body $raw
Assert-KoseiTest ($response.StatusCode -eq 200 -and $response.ContentLength64 -eq $raw.Length) 'HTML応答の状態または長さが不正です。'
Assert-KoseiTest ([Convert]::ToBase64String($stream.ToArray()) -ceq [Convert]::ToBase64String($raw)) '配信で index.html の本文が変わりました。'

Write-Host 'Test-RuntimeHtmlPolicy: PASS' -ForegroundColor Green
