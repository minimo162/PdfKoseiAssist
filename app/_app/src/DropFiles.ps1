# 「送る」と CMD へのドロップで受け付ける形式。画面側（js/engine-controller.mjs の SUPPORTED_EXTENSIONS）と同じ並びにする。
$script:KoseiDropContentTypes = [ordered]@{
    '.pdf'  = 'application/pdf'
    '.docx' = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    '.xlsx' = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    '.xlsm' = 'application/vnd.ms-excel.sheet.macroEnabled.12'
    '.csv'  = 'text/csv'
    '.tsv'  = 'text/tab-separated-values'
    '.pptx' = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    '.txt'  = 'text/plain'
    '.md'   = 'text/markdown'
}
# 校正する文書1つと、日本語の原稿など比べる資料5つまで。
$script:KoseiDropMaxInputs = 6

function Get-KoseiDropContentType {
    param([string]$Path)
    return [string]$script:KoseiDropContentTypes[[IO.Path]::GetExtension($Path).ToLowerInvariant()]
}

function Resolve-KoseiDropInputs {
    param([string[]]$Paths)
    $result = New-Object 'System.Collections.Generic.List[string]'
    foreach ($path in $Paths) {
        if ([string]::IsNullOrWhiteSpace($path)) { continue }
        $full = [IO.Path]::GetFullPath($path)
        if (!(Get-KoseiDropContentType $full)) { throw ('「' + [IO.Path]::GetFileName($path) + '」は校正できない形式です。PDF・Word（.docx）・Excel（.xlsx / .xlsm）・CSV（.csv / .tsv）・PowerPoint（.pptx）・テキスト（.txt / .md）のファイルを選んでください。古い形式（.doc など）は新しい形式で保存し直し、ZIPの中のファイルは先に「すべて展開」してから選んでください。') }
        if (![IO.File]::Exists($full)) { throw ('「' + [IO.Path]::GetFileName($path) + '」が見つかりません。ZIPの中のファイルは、先に「すべて展開」してから選んでください。') }
        if (-not ($result -contains $full)) { $result.Add($full) }
    }
    if ($result.Count -eq 0) { throw '校正するファイルを選んで右クリックし、「送る」の「PDF校正アシストで校正」から実行してください。' }
    if ($result.Count -gt $script:KoseiDropMaxInputs) { throw ('1回に選べるのは' + $script:KoseiDropMaxInputs + 'ファイル（校正する文書1つと、比べる資料5つ）までです。ファイルを減らして、もう一度「送る」を実行してください。') }
    return $result.ToArray()
}

# ファイル名の中の言語の目印（_en・-ja など）は、区切りで挟まれた語だけを見る。
# 部分一致にすると quarter_end.pdf の「_end」を英文の目印と取り違える。
function Test-KoseiDropNameMarker {
    param([string]$Name, [ValidateSet('en','ja')][string]$Language)
    $stem = [IO.Path]::GetFileNameWithoutExtension($Name)
    $token = if ($Language -eq 'en') { 'en|eng|english' } else { 'ja|jp|jpn|japanese' }
    $word = if ($Language -eq 'en') { '英文|英語' } else { '日本語|和文' }
    return ($stem -match ('(?i)(^|[\s_\-.()（）\[\]【】])(' + $token + ')($|[\s_\-.()（）\[\]【】])')) -or ($stem -match $word)
}

# 「送る」の開始通知。利用者向けの説明と同じ「日本語の原稿」「英文のみ」「日本語の整合性チェック」で表す。
function Get-KoseiDropStartNotification {
    param([string]$TargetName, [string]$ReferenceName, [switch]$JapaneseOnly)
    $suffix = if ($ReferenceName) { '（日本語の原稿：' + $ReferenceName + '）' } elseif ($JapaneseOnly) { '（日本語の整合性チェック）' } else { '（英文のみ）' }
    return '校正を始めました：' + $TargetName + $suffix
}

# ファイルを読み込めなかったときの案内。読めなかった方のファイルだけを名指しする。
# 読み込みエラーにパスワードの兆候があれば、同じファイルを送り直しても直らないことをはっきり伝える。
function Get-KoseiDropLoadFailureMessage {
    param([ValidateSet('target','reference','japanese')][string]$Role, [string]$Name, [string]$Detail)
    $kind = if ([IO.Path]::GetExtension($Name) -ieq '.pdf') { 'PDF' } else { 'ファイル' }
    $label = switch ($Role) { 'target' { '英文' + $kind } 'japanese' { '日本語の' + $kind } default { '日本語の原稿' } }
    $head = $label + '「' + $Name + '」を読み込めませんでした。'
    if ($Detail -match '(?i)password|パスワード') {
        return $head + 'パスワード付きの' + $kind + 'には対応していません。資料の管理者に、パスワードのない校正用の' + $kind + 'を用意してもらってから、もう一度「送る」を実行してください。'
    }
    if ($kind -eq 'PDF') {
        return $head + 'パスワード付きのPDFか、壊れたPDFの可能性があります。パスワード付きの場合は、資料の管理者にパスワードのない校正用のPDFを依頼してください。そうでない場合は、元の資料からPDFを作り直して、もう一度「送る」を実行してください。'
    }
    return $head + 'パスワード付きか、壊れている可能性があります。元のアプリで開けるか確かめ、パスワードを外して保存し直してから、もう一度「送る」を実行してください。'
}

# 校正する文書（target）と比べる資料（references）を決める。
# reference は2ファイルまでの従来の呼び出しとの互換用（references の先頭、なければ -1）。
function Get-KoseiDropAssignment {
    param([string[]]$Names, [string[]]$Languages)
    if ($Names.Count -lt 1) { throw 'Expected at least one input' }
    if ($Names.Count -eq 1) { return @{target=0;reference=-1;references=@();needs_prompt=$false} }
    $all = @(0..($Names.Count - 1))
    $known = $Languages.Count -eq $Names.Count
    $target = -1
    if ($known) {
        # 英文がちょうど1つで、残りがすべて日本語のときだけ本文の言語で決める。
        $english = @($all | Where-Object { $Languages[$_] -eq '英語' })
        $japanese = @($all | Where-Object { $Languages[$_] -eq '日本語' })
        if ($english.Count -eq 1 -and $japanese.Count -eq $Names.Count - 1) { $target = $english[0] }
    }
    if ($target -lt 0) {
        $en = @($all | Where-Object { Test-KoseiDropNameMarker $Names[$_] 'en' })
        $ja = @($all | Where-Object { Test-KoseiDropNameMarker $Names[$_] 'ja' })
        $votes = @()
        if ($en.Count -eq 1) { $votes += $en[0] }
        if ($ja.Count -eq $Names.Count - 1) { $votes += @($all | Where-Object { $ja -notcontains $_ }) }
        $unique = @($votes | Select-Object -Unique)
        if ($unique.Count -eq 1) { $target = $unique[0] }
        # ファイル名で決めても、本文の言語と食い違うとき（英文に選んだ方の本文が日本語、など）は決めずに利用者に聞く。
        if ($target -ge 0 -and $known -and ($Languages[$target] -eq '日本語' -or @($all | Where-Object { $_ -ne $target -and $Languages[$_] -eq '英語' }).Count)) { $target = -1 }
    }
    if ($target -lt 0) {
        # 3つ以上のときの選択画面は無い。先頭を仮の対象として返し、呼び出し側が案内する。
        return @{target=-1;reference=$(if ($Names.Count -eq 2) { 2 } else { -1 });references=@();needs_prompt=$true}
    }
    $references = @($all | Where-Object { $_ -ne $target })
    return @{target=$target;reference=$references[0];references=$references;needs_prompt=$false}
}

# 展開し終えた作業フォルダを結果フォルダの名前へ移す。
# 書き込んだ直後のファイルはウイルス対策ソフトなどが開いていることがあり、その間はフォルダごとの
# 名前の変更が「アクセスが拒否されました」になる（実機のダウンロードフォルダで、校正の結果を失った）。
# 少し待って数回やり直し、それでも移せなければ結果フォルダを作ってファイルを1つずつ移す。
function Move-KoseiDropFolder {
    param([string]$Source, [string]$Destination, [int]$Attempts = 5,
        [scriptblock]$DirectoryMove = { param($from, $to) [IO.Directory]::Move($from, $to) })
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        try { & $DirectoryMove $Source $Destination; return }
        catch {
            if (Test-Path -LiteralPath $Destination) { throw }
            if ($attempt -lt $Attempts) { Start-Sleep -Milliseconds (300 * $attempt) }
        }
    }
    # ここまで来たら、移し始めた結果フォルダを別の番号で作り直さない（途中まで移したファイルが散らばる）。
    try {
        $null = [IO.Directory]::CreateDirectory($Destination)
        foreach ($file in [IO.Directory]::GetFiles($Source, '*', [IO.SearchOption]::AllDirectories)) {
            $target = Join-Path $Destination $file.Substring($Source.Length + 1)
            $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
            [IO.File]::Move($file, $target)
        }
    } catch {
        $failure = [IO.IOException]::new('結果フォルダ「' + [IO.Path]::GetFileName($Destination) + '」へファイルを移せませんでした。ウイルス対策ソフトなどがファイルを確認中の可能性があります。少し待ってから、もう一度「送る」を実行してください。', $_.Exception)
        $failure.Data['kosei_move_started'] = $true
        throw $failure
    }
    # 空になった作業フォルダは消せなくても結果には関わらないので、失敗しても止めない。
    try { [IO.Directory]::Delete($Source, $true) } catch {}
}

function Expand-KoseiDropReport {
    param([string]$ZipPath, [string]$TargetPath, [switch]$Incomplete,
        [string]$FallbackRoot = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'PDF校正アシスト結果'))
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $name = [IO.Path]::GetFileNameWithoutExtension($TargetPath) + '_校正結果'
    if ($Incomplete) { $name += '_一部未完了' }
    $parent = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($TargetPath))
    $fallback = $false; $partial = $null
    foreach ($candidate in @($parent, $FallbackRoot)) {
        try {
            $candidate = [IO.Path]::GetFullPath($candidate)
            $null = [IO.Directory]::CreateDirectory($candidate)
            $partial = Join-Path $candidate ('.' + [guid]::NewGuid().ToString('N') + '.partial')
            $null = [IO.Directory]::CreateDirectory($partial)
            # Check actual write access before choosing this destination.
            $probe = Join-Path $partial '.write-probe'
            [IO.File]::WriteAllBytes($probe, [byte[]]@()); [IO.File]::Delete($probe)
            $parent = $candidate; break
        } catch {
            if ($partial -and [IO.Directory]::Exists($partial)) { [IO.Directory]::Delete($partial) }
            $partial = $null; $fallback = $true
        }
    }
    if (-not $partial) { throw '結果を保存できません。元のフォルダとドキュメントの書き込み権限を確認してください。' }
    $archive = $null
    try {
        $archive = [IO.Compression.ZipFile]::OpenRead($ZipPath)
        foreach ($entry in $archive.Entries) {
            $entryName = $entry.FullName.Replace('\','/')
            if ($entryName.StartsWith('/') -or $entryName.Contains(':') -or @($entryName.Split('/') | Where-Object { $_ -eq '..' -or $_ -eq '.' }).Count) { throw 'レポートZIP内に不正なパスがあります。' }
            $dest = [IO.Path]::GetFullPath((Join-Path $partial $entryName))
            if (-not $dest.StartsWith($partial + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'レポートZIP内に不正なパスがあります。' }
            if ($entryName.EndsWith('/')) { $null=[IO.Directory]::CreateDirectory($dest); continue }
            $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
            $source = $entry.Open(); $output = $null
            try { $output=[IO.File]::Open($dest,[IO.FileMode]::CreateNew); $source.CopyTo($output) }
            finally { $source.Dispose(); if ($output) { $output.Dispose() } }
        }
        $archive.Dispose(); $archive = $null
        for ($number=1; ; $number++) {
            $leaf = if ($number -eq 1) { $name } else { $name + ' (' + $number + ')' }
            $destination = Join-Path $parent $leaf
            if (Test-Path -LiteralPath $destination) { continue }
            try { Move-KoseiDropFolder $partial $destination; $partial=$null; break }
            catch { if (!$_.Exception.Data['kosei_move_started'] -and (Test-Path -LiteralPath $destination)) { continue }; throw }
        }
        return @{path=$destination;fallback=$fallback}
    } finally {
        if ($archive) { $archive.Dispose() }
        if ($partial -and [IO.Directory]::Exists($partial)) {
            $resolved = [IO.Path]::GetFullPath($partial)
            if ($resolved.StartsWith($parent + [IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetFileName($resolved) -match '^\.[0-9a-f]{32}\.partial$') {
                Remove-Item -LiteralPath $resolved -Recurse -Force
            }
        }
    }
}
