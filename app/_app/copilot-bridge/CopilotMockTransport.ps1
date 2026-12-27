function Write-BridgeEvent($Operation) {
    $event=@{op=$Operation;jobId=$null;t=[datetime]::UtcNow.ToString('o')}
    if ($context.Job) { $event.jobId=$context.Job.View.jobId }
    if ($Operation -eq 'child') {
        $event.childPid=$Shared.Browser.Child.Id
        $event.startTimeUtc=$Shared.Browser.Child.StartTime.ToUniversalTime().ToString('o')
    }
    [Threading.Monitor]::Enter($Shared.Browser)
    try {
        [IO.File]::AppendAllText((Join-Path $Options.StateDir 'mock-events.jsonl'),(ConvertTo-Json -InputObject $event -Compress)+[Environment]::NewLine)
    } finally { [Threading.Monitor]::Exit($Shared.Browser) }
}

function Start-Warmup {
    $Shared.Browser.Child=$Options.Group.Start("$PSHOME\powershell.exe",'-NoLogo -NoProfile -STA -NonInteractive -Command "Start-Sleep -Seconds 3600"')
    Write-BridgeEvent child
}

function Open-AgentChat($Url,[switch]$SkipAuto) {
    Close-BridgeTab
    Write-BridgeEvent newTab
    $session.Url=$Url
    if ($env:COPILOT_BRIDGE_MOCK_AGENT_LANDING) {
        $routes=ConvertFrom-Json -InputObject $env:COPILOT_BRIDGE_MOCK_AGENT_LANDING
        $landing=$routes.PSObject.Properties[$Url]
        if ($landing -and $landing.Name -ceq $Url) { $session.Url=$landing.Value }
    }
    $session.Origin=Assert-BridgeAgentLanding $Url $session.Url
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-family') {
        $session.Models=@('Auto','GPT-6.2','GPT-6.2 Sol','Opus 5.5','Sonnet 5.5','Think Deeper')
    } else { $session.Models=@('Auto','Limited') }
    $session.ModelsScanned=$true
    Write-BridgeEvent agentOpen
}

function Open-NewChat {
    $url=if ($Shared['MockSignedIn']) { $BridgeOrigins[0] } else { $env:COPILOT_BRIDGE_MOCK_ORIGIN }
    if (!$url) { $url=$BridgeOrigins[0] }
    $watch=[Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        Assert-BridgeActive $context
        try { $session.Origin=Get-BridgeOrigin $url; break }
        catch {
            if ($_.Exception.Message -ne 'signin_required' -or $watch.Elapsed.TotalSeconds -ge 8) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -in 'model-family','chat-api') {
        $Shared.Models=@('Auto','GPT-6.2','GPT-6.2 Sol','Opus 5.5','Sonnet 5.5','Think Deeper')
    } else { $Shared.Models=@('Auto','Limited','Second') }
    $Shared.ModelsScanned=$true
    $session.Turns=0
    $session.Url=$url
    Write-BridgeEvent newChat
    $until=[datetime]::UtcNow.AddMilliseconds([int]$env:COPILOT_BRIDGE_MOCK_NEWCHAT_MS)
    while ([datetime]::UtcNow -lt $until) { Assert-BridgeActive $context; Start-Sleep -Milliseconds 20 }
}

# Keeps the tab, as the real transport does. A prompt of mock:reset-fail makes the next reset fail once.
function Reset-BridgeChatTab {
    if ($session['ResetFail'] -or !$session['Url']) {
        $session.Remove('ResetFail')
        Close-BridgeTab
        Open-NewChat
        return $false
    }
    $session.Turns=0
    $session.Text=$session.ConversationUrl=$null
    Write-BridgeEvent resetChat
    Write-BridgeEvent newChat
    $true
}

function Select-BridgeModel($Name) { Write-BridgeEvent selectModel }

function Resume-BridgeConversation($Url) {
    $session.Url=$Url
    Write-BridgeEvent resume
}

function Show-BridgeWindow {
    Write-BridgeEvent show
    Write-BridgeEvent front
}

function Get-BridgeSigninStatus {
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'signin-recover') { $Shared.MockSignedIn=$true }
    $url=if ($Shared['MockSignedIn']) { $BridgeOrigins[0] } else { $env:COPILOT_BRIDGE_MOCK_ORIGIN }
    $null=Get-BridgeOrigin $url
    @{ready=$true;signin=$false}
}

function Hide-BridgeWindow { Write-BridgeEvent hide }

# The mock treats its reply text as Markdown source. Text is the same string, so older contracts are unaffected.
function ConvertFrom-MockMarkdown([string]$Markdown) {
    if ($session['RichSource'] -cne $Markdown -or !$session['Rich']) {
        $blocks=@(foreach ($m in [regex]::Matches($Markdown,'(?ms)^(`{3,})([^\r\n`]*)\r?\n(.*?)^\1[ \t]*\r?$')) {
            @{language=$m.Groups[2].Value.Trim();code=($m.Groups[3].Value -replace '\r?\n\z','')}
        })
        $seen=@{}
        $citations=@(foreach ($m in [regex]::Matches($Markdown,'(?<!!)\[([^\]\r\n]+)\]\((https?://[^)\s]+)\)')) {
            if ($seen.ContainsKey($m.Groups[2].Value)) { continue }
            $seen[$m.Groups[2].Value]=$true
            @{title=$m.Groups[1].Value;url=$m.Groups[2].Value}
        })
        $session.RichSource=$Markdown
        $session.Rich=@{codeBlocks=$blocks;citations=$citations}
    }
    $session.Rich
}

# What a reader of the rendered page would copy: headings, table rules, fences and link targets are gone.
function ConvertTo-MockPlainText([string]$Markdown) {
    $lines=@(foreach ($line in $Markdown -split '\r?\n') {
        if ($line -match '^\s*(`{3,}|\|(\s*-{3,}\s*\|)+\s*$)') { continue }
        if ($line -match '^\|') { $line=$line.Trim('|',' ') -replace '\s*(?<!\\)\|\s*','' }
        ($line -replace '^#{1,6} ','' -replace '\[([^\]]+)\]\(https?://[^)\s]+\)','$1').Replace('**','')
    })
    ($lines -join "`n").Trim()
}

function Get-BridgeSnapshot {
    $snapshot=@{text=$session.Text;toolText='';security=$false;users=$session.Turns;limit=$false;limitScope='transient';blocked=$false;busy=$false;progress=0;links=@()
        refused=$false;truncated=($session['Truncated'] -eq $true);conversation=$false;markdown=[string]$session.Text}
    if ($session['Frames']) {
        # Each read moves one frame on, so a scripted reply grows, shrinks or hits a limit at an exact point.
        $index=[Math]::Min([int]$session.FrameIndex,$session.Frames.Count-1)
        $session.FrameIndex=$index+1
        $frame=$session.Frames[$index]
        $snapshot.busy=$index -lt $session.Frames.Count-1
        $snapshot.markdown=[string](Get-BridgeField $frame markdown (Get-BridgeField $frame text ''))
        $snapshot.text=[string](Get-BridgeField $frame text (ConvertTo-MockPlainText $snapshot.markdown))
        $snapshot.limitScope=Get-BridgeField $frame limitScope 'transient'
        foreach ($name in 'limit','security','blocked','refused','truncated') { $snapshot[$name]=[bool](Get-BridgeField $frame $name $false) }
    }
    $rich=ConvertFrom-MockMarkdown $snapshot.markdown
    $snapshot.codeBlocks=$rich.codeBlocks
    $snapshot.citations=$rich.citations
    $snapshot
}

# Scenario chat-api. The prompt carries mock:script=<Base64 JSON>, so one host can play many replies.
# attempts holds one list of frames per tried model.
function Start-MockScript($Request) {
    $session.Remove('Frames')
    $match=[regex]::Match([string]$Request.prompt,'mock:script=([A-Za-z0-9+/=]+)')
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -cne 'chat-api') { return }
    $Request.completion.timeouts.stableMs=50
    if (!$match.Success) { return }
    $script=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($match.Groups[1].Value)))
    $Request.completion.timeouts.stableMs=[int](Get-BridgeField $script stableMs 50)
    $fail=Get-BridgeField $script fail
    if ($fail) { throw $fail }
    $job=$context.Job
    $attempt=[int]$job['MockAttempt']
    $job['MockAttempt']=$attempt+1
    $attempts=@($script.attempts)
    $session.Frames=@($attempts[[Math]::Min($attempt,$attempts.Count-1)].frames)
    $session.FrameIndex=0
}

# Scenario allin-pipeline. A deterministic stand-in for the replies of one document pipeline.
# It runs only inside the mock transport, which the host refuses unless COPILOT_BRIDGE_ALLOW_MOCK is 1.
function Get-MockHash([byte[]]$Bytes) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
}

function Get-MockAttachment($Request,$Name) {
    foreach ($file in $Request.files) {
        if ([IO.Path]::GetFileName([string]$file.path) -ceq $Name) { return ,[IO.File]::ReadAllBytes($file.path) }
    }
    throw "mock_attachment_missing $Name"
}

function ConvertTo-MockHtml($Text) { [Net.WebUtility]::HtmlEncode([string]$Text) }

function ConvertTo-MockJson($Value) { ConvertTo-Json -InputObject $Value -Depth 12 -Compress }

function New-MockArtifactLine($Name,[byte[]]$Bytes) {
    $buffer=[IO.MemoryStream]::new()
    try {
        $gzip=[IO.Compression.GZipStream]::new($buffer,[IO.Compression.CompressionMode]::Compress,$true)
        try { $gzip.Write($Bytes,0,$Bytes.Length) } finally { $gzip.Dispose() }
        "BRIDGE-ARTIFACT-GZB64 $Name "+[Convert]::ToBase64String($buffer.ToArray())
    } finally { $buffer.Dispose() }
}

# Files is a list of name and bytes. The marker carries the real sizes and digests.
function New-MockStageReply($Stage,$Files) {
    $lines=@(foreach ($file in $Files) { New-MockArtifactLine $file.name $file.bytes })
    $outputs=@(foreach ($file in $Files) { [ordered]@{name=$file.name;bytes=$file.bytes.Length;sha256=(Get-MockHash $file.bytes)} })
    $report=[ordered]@{outputs=$outputs}
    # A transported page is also declared by its decoded size and digest.
    foreach ($file in $Files) {
        if ($file.name -cne 'summary.html.b64.txt') { continue }
        $raw=[Convert]::FromBase64String([Text.Encoding]::ASCII.GetString($file.bytes))
        $report.html=[ordered]@{name='summary.html';bytes=$raw.Length;sha256=(Get-MockHash $raw)}
    }
    $fence=[string][char]96*3
    ($lines -join "`n")+"`n$fence`nALLIN-$Stage-DONE "+(ConvertTo-MockJson $report)+"`n$fence"
}

function New-MockFailure($Stage,$Reason) { "ALLIN-$Stage-FAIL {`"reason`":`"$Reason`"}" }

function Expand-MockZip([byte[]]$Bytes) {
    Add-Type -AssemblyName System.IO.Compression
    $entries=[ordered]@{}
    $stream=[IO.MemoryStream]::new($Bytes)
    $zip=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Read)
    try {
        foreach ($entry in $zip.Entries) {
            if ($entry.FullName.EndsWith('/')) { continue }
            $source=$entry.Open()
            $copy=[IO.MemoryStream]::new()
            try { $source.CopyTo($copy); $entries[$entry.FullName.Replace('\','/')]=$copy.ToArray() }
            finally { $source.Dispose();$copy.Dispose() }
        }
    } finally { $zip.Dispose();$stream.Dispose() }
    $entries
}

function New-MockZip($Entries) {
    Add-Type -AssemblyName System.IO.Compression
    $stream=[IO.MemoryStream]::new()
    try {
        $zip=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Create,$true)
        try {
            foreach ($name in $Entries.Keys) {
                $data=if ($Entries[$name] -is [string]) { [Text.Encoding]::UTF8.GetBytes($Entries[$name]) } else { $Entries[$name] }
                $target=$zip.CreateEntry($name).Open()
                try { $target.Write($data,0,$data.Length) } finally { $target.Dispose() }
            }
        } finally { $zip.Dispose() }
        return ,$stream.ToArray()
    } finally { $stream.Dispose() }
}

function Read-MockPack($Request,$Prompt) {
    $encoded=[Text.StringBuilder]::new()
    foreach ($m in [regex]::Matches($Prompt,'(?m)^(?:[-*•・][ \t]*)?(pack[A-Za-z0-9_]*\.b64\.txt)[ \t]*$')) {
        [void]$encoded.Append(([Text.Encoding]::ASCII.GetString((Get-MockAttachment $Request $m.Groups[1].Value)) -replace '\s',''))
    }
    $wanted=[regex]::Matches($Prompt,'hexdigest\(\)\s*==\s*"([0-9a-f]{64})"')
    if (!$encoded.Length -or !$wanted.Count) { return }
    $raw=[Convert]::FromBase64String($encoded.ToString())
    if ((Get-MockHash $raw) -cne $wanted[$wanted.Count-1].Groups[1].Value) { return }
    Expand-MockZip $raw
}

function Get-MockText($Pack,$Name) {
    if (!$Pack.Contains($Name)) { return '' }
    [Text.Encoding]::UTF8.GetString($Pack[$Name]).TrimStart([char]0xFEFF)
}

function Get-MockForm($Prompt) {
    $m=[regex]::Match($Prompt,'(?m)^仕上げの型：(.+?)\s*$')
    if (!$m.Success) { return 'auto' }
    switch ($m.Groups[1].Value) { '操作手順書' { 'procedure' } '要約・議事メモ' { 'summary' } '解説・ナレッジ' { 'knowledge' } default { 'auto' } }
}

# Large frames would only slow the test down, so other pictures are reduced. Edited figures keep their exact bytes.
function ConvertTo-MockDataUri($Name,[byte[]]$Bytes) {
    if ($Name -notlike 'edited_fig_*') {
        Add-Type -AssemblyName System.Drawing
        $source=[IO.MemoryStream]::new($Bytes)
        $image=$null;$small=$null;$canvas=$null
        $output=[IO.MemoryStream]::new()
        try {
            $image=[Drawing.Image]::FromStream($source)
            $scale=[Math]::Min(1.0,960.0/[Math]::Max($image.Width,$image.Height))
            $small=[Drawing.Bitmap]::new([Math]::Max(1,[int]($image.Width*$scale)),[Math]::Max(1,[int]($image.Height*$scale)))
            $canvas=[Drawing.Graphics]::FromImage($small)
            $canvas.DrawImage($image,0,0,$small.Width,$small.Height)
            $small.Save($output,[Drawing.Imaging.ImageFormat]::Jpeg)
            $Bytes=$output.ToArray()
        } finally { foreach ($item in $canvas,$small,$image,$output,$source) { if ($item) { $item.Dispose() } } }
    }
    $kind=if ($Bytes[0] -eq 0x89) { 'png' } else { 'jpeg' }
    "data:image/$kind;base64,"+[Convert]::ToBase64String($Bytes)
}

function Get-MockPlanReply($Request,$Prompt) {
    $form=Get-MockForm $Prompt
    $names=@($Request.files | ForEach-Object { [IO.Path]::GetFileName([string]$_.path) })
    if ('plan_draft.json.txt' -cin $names) {
        $draft=[Text.Encoding]::UTF8.GetString((Get-MockAttachment $Request 'plan_draft.json.txt')).TrimStart([char]0xFEFF) | ConvertFrom-Json
        $sections=@(foreach ($row in $draft.sections) { [ordered]@{title=$row.title;summary=$row.summary;visualHint=$row.visualHint} })
        $wish=[regex]::Match($Prompt,'(?s)練り直しの要望は次のとおりです。\n(.+?)\n(?:\n|■)').Groups[1].Value -replace '\s+',' '
        if ($wish) { $sections+=[ordered]@{title='追加の章：'+$wish.Substring(0,[Math]::Min(40,$wish.Length));summary="要望を反映する章。$wish";visualHint=''} }
        $kept=if ($draft.recommendedForm -cin 'procedure','summary','knowledge') { $draft.recommendedForm } elseif ($form -ne 'auto') { $form } else { 'procedure' }
        $proposal=[ordered]@{schema=1;title=$draft.title;recommendedForm=$kept;readerGoal=$draft.readerGoal;sections=$sections;questions=@()}
    } else {
        $source=[Text.Encoding]::UTF8.GetString((Get-MockAttachment $Request 'plan_source.txt'))
        if ($form -eq 'auto') { $form='procedure' }
        $titles=switch ($form) {
            'summary' { '結論に至った理由','決定した進め方','残る課題' }
            'knowledge' { '背景と目的','判断基準','例外への対応' }
            default { '準備するもの','基本の操作','完了の確認' }
        }
        $sections=@(foreach ($title in $titles) { [ordered]@{title=$title;summary="$title について、素材で確認できた要点を書く。";visualHint=$(if ($form -eq 'procedure') { '操作に対応する図版' } else { '' })} })
        $proposal=[ordered]@{schema=1;title='模擬の構成案';recommendedForm=$form;readerGoal="担当者が、読んだ後に作業を進められる（素材 $($source.Length) 字）";sections=$sections
            questions=@([ordered]@{question='例外の扱いも対象に含めますか'})}
    }
    New-MockStageReply P @(@{name='plan-proposal.json.txt';bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-MockJson $proposal))})
}

function Get-MockAnalysisReply($Request,$Prompt) {
    $segment=[regex]::Match($Prompt,'区間 (P\d\d) の分析').Groups[1].Value
    $pack=Read-MockPack $Request $Prompt
    if (!$pack) { return New-MockFailure A pack_sha }
    $frames=@($pack.Keys | Where-Object { $_ -match '^(state_\d|vp_P)' -and $_ -notmatch 'sheet' } | Select-Object -First 6)
    $speech=@()
    foreach ($file in $Request.files) {
        if ([IO.Path]::GetFileName([string]$file.path) -ceq "transcript_$segment.txt") { $speech=@([IO.File]::ReadAllLines($file.path) | Where-Object { $_ -match '^\[' } | Select-Object -First 8) }
    }
    $lines=@("# 区間 $segment の分析",'','## 流れ','')+@($speech | ForEach-Object { "- $_" })+@('','## 画面の操作','')
    $n=0
    foreach ($frame in $frames) { $n++; $lines+="$n. [00:00:00] 操作の画面 $n。裏付け：$frame" }
    $lines+=@('','## 要確認','','- 模擬の分析です。')
    New-MockStageReply A @(@{name="analysis_$segment.md";bytes=[Text.Encoding]::UTF8.GetBytes(($lines -join "`n")+"`n")})
}

function New-MockSummaryHtml($Pack,$Prompt,$Context) {
    $agreed=@([regex]::Matches($Prompt,'(?m)^章\d+：(.+?)\s*$') | ForEach-Object { $_.Groups[1].Value })
    $form=Get-MockForm $Prompt
    if ($form -eq 'auto') { $form=if ($Context.route -eq 'V') { 'procedure' } else { 'knowledge' } }
    $titled=[regex]::Match($Prompt,'(?m)^合意済みの構成案[\s\S]*?^題名：(.+?)\s*$')
    $title=if ($titled.Success) { $titled.Groups[1].Value } else { '模擬のまとめ' }
    if (!$agreed.Count) {
        $agreed=switch ($form) { 'summary' { '論点の整理','残る課題' } 'knowledge' { '背景','判断基準' } default { '基本の操作','完了の確認' } }
    }
    $meta=switch ($form) { 'summary' { 'minutes' } default { $form } }
    $pictures=@($Pack.Keys | Where-Object { $_ -match '^(state_\d|vp_P|materials/images/)' -and $_ -notmatch 'sheet' -and $_ -match '\.(jpe?g|png)$' } | Select-Object -First 6)
    $answers=@([regex]::Matches($Prompt,'(?m)^確認した事項：(.+?)\s*$') | ForEach-Object { $_.Groups[1].Value })
    $html=[Text.StringBuilder]::new()
    [void]$html.Append('<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="allin-form" content="'+$meta+'"><title>'+(ConvertTo-MockHtml $title)+'</title><style>'+(Get-MockText $Pack 'reference_document.css')+'</style></head><body><div class="mb-page"><div class="mb-hero"><header class="mb-header"><div><h1>'+(ConvertTo-MockHtml $title)+'</h1></div></header>')
    $notes=@($Context.deficits)+$answers
    $lead=@($notes | Where-Object { $_ } | ForEach-Object { '<li>'+(ConvertTo-MockHtml $_)+'</li>' })
    if ($form -eq 'summary') {
        [void]$html.Append('<div class="mb-summary"><ul><li><strong>結論・要点</strong>：模擬の結論を先に示す。</li><li><strong>決定事項</strong>：未決。</li><li><strong>次の一手</strong>：担当者が残る課題を確かめる。</li>'+($lead -join '')+'</ul></div>')
    } else { [void]$html.Append('<p class="mb-lede">素材で確認できた内容を、使う順に示す。</p>') }
    [void]$html.Append('<nav class="mb-toc"><ol>')
    for ($i=1;$i -le $agreed.Count;$i++) { [void]$html.Append("<li><a href=`"#c$i`">"+(ConvertTo-MockHtml $agreed[$i-1])+'</a></li>') }
    [void]$html.Append('</ol></nav></div><div class="mb-wrap"><main class="mb-main">')
    if ($form -ne 'summary' -and $lead.Count) { [void]$html.Append('<ul>'+($lead -join '')+'</ul>') }
    $used=0;$step=0
    for ($i=1;$i -le $agreed.Count;$i++) {
        $heading=ConvertTo-MockHtml $agreed[$i-1]
        [void]$html.Append("<h2 id=`"c$i`">$heading</h2><p>$heading の内容を、素材で確認できた範囲で説明する。</p>")
        if ($form -ne 'procedure') { continue }
        [void]$html.Append('<div class="mb-steps">')
        for ($k=1;$k -le 2;$k++) {
            $step++
            $figure=''
            if ($used -lt $pictures.Count) {
                $name=$pictures[$used];$used++
                $uri=ConvertTo-MockDataUri ([IO.Path]::GetFileName($name)) $Pack[$name]
                $figure="<figure class=`"mb-figure mb-step-media`"><div class=`"mb-figure-frame`"><img src=`"$uri`" alt=`"操作 $step の対象`" data-figure=`"G$('{0:D2}' -f $used)`"></div><figcaption>操作 $step の対象と結果</figcaption></figure>"
            }
            [void]$html.Append("<div class=`"mb-step`"><div class=`"mb-step-body`"><div class=`"mb-step-head`"><span class=`"mb-step-num`">$step</span><h3 class=`"mb-step-title`">操作 $step の実行</h3></div><div class=`"mb-step-text`"><p>対象の欄を選び、内容 $step を入力する。</p><p class=`"mb-step-check`">確認：内容 $step が一覧に出ている。</p></div></div>$figure</div>")
        }
        [void]$html.Append('</div>')
    }
    [void]$html.Append('</main></div></div></body></html>')
    $html.ToString()
}

# A follow-up starts from the previous HTML: only the requested chapter gains the change, every figure keeps its edited pixels.
function Update-MockSummaryHtml($Pack,$Prompt) {
    $html=Get-MockText $Pack 'materials/previous_summary.html'
    foreach ($origin in [regex]::Matches($html,'data-redacted-origin="([^"]+)"')) {
        $leaf=[Net.WebUtility]::HtmlDecode($origin.Groups[1].Value)
        if (@($Pack.Keys | Where-Object { [IO.Path]::GetFileName($_) -eq $leaf }).Count) { throw 'redacted_origin' }
    }
    if ($html -match 'data-redacted="1"' -and @($Pack.Keys | Where-Object { $_ -match '\.(jpe?g|png|webp|gif)$' -and $_ -notmatch '^materials/images/edited_fig_\d{3}\.(jpg|png)$' }).Count) { throw 'redacted_origin' }
    $html=[regex]::Replace($html,'src="materials/images/(edited_fig_\d{3}\.(?:jpg|png))"',{
        param($m)
        'src="'+(ConvertTo-MockDataUri $m.Groups[1].Value $Pack['materials/images/'+$m.Groups[1].Value])+'"'
    })
    $wish=[regex]::Match($Prompt,'(?m)^調整の指示は次のとおりです。\n(.+)$').Groups[1].Value.Trim()
    $change='<p>調整の反映：'+(ConvertTo-MockHtml $wish)+'</p>'
    $target=[regex]::Match($Prompt,'(?m)^・指定された章（(.+)）のみを指示に従って改稿し').Groups[1].Value
    $at=-1
    foreach ($m in [regex]::Matches($html,'(?s)<h2\b[^>]*>(.*?)</h2>')) {
        $text=[Net.WebUtility]::HtmlDecode([regex]::Replace($m.Groups[1].Value,'<[^>]+>','')) -replace '\s+',' '
        if (!$target -or $text.Trim() -ceq $target) { $at=$m.Index+$m.Length; break }
    }
    if ($at -lt 0) { throw 'target_missing' }
    $html=$html.Insert($at,$change)
    $form=Get-MockForm $Prompt
    if ($form -ne 'auto') {
        $meta=if ($form -eq 'summary') { 'minutes' } else { $form }
        $html=[regex]::Replace($html,'(<meta name="allin-form" content=")[^"]*"','${1}'+$meta+'"')
    }
    $html
}

function New-MockSummaryFiles($Html,$Plan) {
    $bytes=[Text.Encoding]::UTF8.GetBytes($Html)
    $Plan.source_sha256=Get-MockHash $bytes
    @{name='summary.html.b64.txt';bytes=[Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($bytes))}
    @{name='render-plan.json.txt';bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-MockJson $Plan))}
}

function Get-MockSummaryReply($Request,$Prompt) {
    $pack=Read-MockPack $Request $Prompt
    if (!$pack) { return New-MockFailure S pack_sha }
    $context=Get-MockText $pack 'render-context.json.txt' | ConvertFrom-Json
    try { $html=if ($pack.Contains('materials/previous_summary.html')) { Update-MockSummaryHtml $pack $Prompt } else { New-MockSummaryHtml $pack $Prompt $context } }
    catch { if ($_.Exception.Message -cin 'redacted_origin','target_missing') { return New-MockFailure S $_.Exception.Message }; throw }
    foreach ($notice in $context.deficits) {
        if (!$html.Contains((ConvertTo-MockHtml $notice))) { $html=[regex]::new('<main\b[^>]*>').Replace($html,{ param($m) $m.Value+'<p>'+(ConvertTo-MockHtml $notice)+'</p>' },1) }
    }
    $plan=[ordered]@{schema=1;requested=@($context.default_formats);selection='default';warnings=@();source_sha256='';app_version=$context.app_version
        recording=$context.recording;recording_id=$context.recording_id;generated=[datetime]::Today.ToString('yyyy-MM-dd');deficits=@($context.deficits);mismatches=0;route=$context.route}
    New-MockStageReply S @(New-MockSummaryFiles $html $plan)
}

function Get-MockBlocks($Html) {
    $clean=[regex]::Replace($Html,'(?is)<!--.*?-->|<(style|script)\b[^>]*>.*?</\1\s*>|<head\b.*?</head>','')
    foreach ($m in [regex]::Matches($clean,'(?is)<(?<tag>h[1-6]|p|li|th|td|figcaption|dt|dd|summary)\b[^>]*>(?<text>.*?)</\k<tag>\s*>|<span class="mb-step-num">(?<num>.*?)</span>|<img\b[^>]*?\ssrc="data:image/(?<kind>png|jpeg|jpg);base64,(?<data>[^"]+)"[^>]*>')) {
        if ($m.Groups['data'].Success) { @{kind='img';type=$(if ($m.Groups['kind'].Value -eq 'png') { 'png' } else { 'jpeg' });bytes=[Convert]::FromBase64String($m.Groups['data'].Value)}; continue }
        $raw=if ($m.Groups['num'].Success) { $m.Groups['num'].Value } else { $m.Groups['text'].Value }
        $text=([Net.WebUtility]::HtmlDecode([regex]::Replace($raw,'<[^>]+>',' ')) -replace '\s+',' ').Trim()
        if ($text) { @{kind=$(if ($m.Groups['num'].Success) { 'num' } else { $m.Groups['tag'].Value.ToLowerInvariant() });text=$text} }
    }
}

function New-MockOffice($Blocks,[bool]$Word) {
    $xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    $types='http://schemas.openxmlformats.org/package/2006/content-types'
    $rels='http://schemas.openxmlformats.org/package/2006/relationships'
    $office='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    $draw='http://schemas.openxmlformats.org/drawingml/2006/main'
    $folder=if ($Word) { 'word' } else { 'xl' }
    $entries=[ordered]@{};$links='';$body='';$anchors='';$n=0;$row=0
    foreach ($block in $Blocks) {
        $row++
        if ($block.kind -eq 'img') {
            $n++
            $entries["$folder/media/image$n.$($block.type)"]=$block.bytes
            $links+="<Relationship Id=`"rIdImg$n`" Type=`"$office/image`" Target=`"$(if (!$Word) { '../' })media/image$n.$($block.type)`"/>"
            if ($Word) {
                $body+="<w:p><w:r><w:drawing><wp:inline><wp:extent cx=`"4572000`" cy=`"2571750`"/><wp:docPr id=`"$n`" name=`"Figure $n`"/><a:graphic><a:graphicData uri=`"http://schemas.openxmlformats.org/drawingml/2006/picture`"><pic:pic><pic:nvPicPr><pic:cNvPr id=`"$n`" name=`"Figure $n`"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed=`"rIdImg$n`"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x=`"0`" y=`"0`"/><a:ext cx=`"4572000`" cy=`"2571750`"/></a:xfrm><a:prstGeom prst=`"rect`"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"
            } else {
                $anchors+="<xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>$($row-1)</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx=`"1600200`" cy=`"900112`"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id=`"$n`" name=`"Figure $n`"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed=`"rIdImg$n`"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:prstGeom prst=`"rect`"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>"
            }
            continue
        }
        $text=[Security.SecurityElement]::Escape($block.text)
        if ($Word) { $body+="<w:p><w:r><w:t xml:space=`"preserve`">$text</w:t></w:r></w:p>" }
        else { $body+="<row r=`"$row`"><c r=`"A$row`" t=`"inlineStr`"><is><t xml:space=`"preserve`">$text</t></is></c></row>" }
    }
    $media='<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>'
    if ($Word) {
        $entries['[Content_Types].xml']="$xml<Types xmlns=`"$types`">$media<Override PartName=`"/word/document.xml`" ContentType=`"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml`"/></Types>"
        $entries['_rels/.rels']="$xml<Relationships xmlns=`"$rels`"><Relationship Id=`"rId1`" Type=`"$office/officeDocument`" Target=`"word/document.xml`"/></Relationships>"
        $entries['word/_rels/document.xml.rels']="$xml<Relationships xmlns=`"$rels`">$links</Relationships>"
        $entries['word/document.xml']="$xml<w:document xmlns:w=`"http://schemas.openxmlformats.org/wordprocessingml/2006/main`" xmlns:r=`"$office`" xmlns:wp=`"http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing`" xmlns:a=`"$draw`" xmlns:pic=`"http://schemas.openxmlformats.org/drawingml/2006/picture`"><w:body>$body</w:body></w:document>"
    } else {
        $main='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
        $sheet='application/vnd.openxmlformats-officedocument.spreadsheetml'
        $entries['[Content_Types].xml']="$xml<Types xmlns=`"$types`">$media<Override PartName=`"/xl/workbook.xml`" ContentType=`"$sheet.sheet.main+xml`"/><Override PartName=`"/xl/worksheets/sheet1.xml`" ContentType=`"$sheet.worksheet+xml`"/>$(if ($n) { '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' })</Types>"
        $entries['_rels/.rels']="$xml<Relationships xmlns=`"$rels`"><Relationship Id=`"rId1`" Type=`"$office/officeDocument`" Target=`"xl/workbook.xml`"/></Relationships>"
        $entries['xl/workbook.xml']="$xml<workbook xmlns=`"$main`" xmlns:r=`"$office`"><sheets><sheet name=`"まとめ`" sheetId=`"1`" r:id=`"rId1`"/></sheets></workbook>"
        $entries['xl/_rels/workbook.xml.rels']="$xml<Relationships xmlns=`"$rels`"><Relationship Id=`"rId1`" Type=`"$office/worksheet`" Target=`"worksheets/sheet1.xml`"/></Relationships>"
        $entries['xl/worksheets/sheet1.xml']="$xml<worksheet xmlns=`"$main`" xmlns:r=`"$office`"><sheetViews><sheetView showGridLines=`"0`" workbookViewId=`"0`"/></sheetViews><sheetData>$body</sheetData>$(if ($n) { '<drawing r:id="rId1"/>' })</worksheet>"
        if ($n) {
            $entries['xl/worksheets/_rels/sheet1.xml.rels']="$xml<Relationships xmlns=`"$rels`"><Relationship Id=`"rId1`" Type=`"$office/drawing`" Target=`"../drawings/drawing1.xml`"/></Relationships>"
            $entries['xl/drawings/drawing1.xml']="$xml<xdr:wsDr xmlns:xdr=`"http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing`" xmlns:a=`"$draw`" xmlns:r=`"$office`">$anchors</xdr:wsDr>"
            $entries['xl/drawings/_rels/drawing1.xml.rels']="$xml<Relationships xmlns=`"$rels`">$links</Relationships>"
        }
    }
    New-MockZip $entries
}

function New-MockMarkdown($Blocks) {
    $lines=@(foreach ($block in $Blocks) {
        switch -Regex ($block.kind) {
            '^h[1-6]$' { ('#'*[int]$block.kind.Substring(1))+' '+$block.text }
            '^li$' { '- '+$block.text }
            '^img$' { '図：資料図版' }
            default { $block.text }
        }
    })
    [Text.Encoding]::UTF8.GetBytes(($lines -join "`n`n")+"`n")
}

function New-MockSkill($Plan) {
    $id=if ($Plan.recording_id -cmatch '\A[0-9a-f]{12}\z') { $Plan.recording_id } else { '000000000000' }
    $entries=[ordered]@{
        'SKILL.md'="---`nname: recorded-workflow-$id`ndescription: `"模擬の業務スキル`"`n---`n# 適用場面`n模擬の検査`n"
        'references/evidence.md'="- E-S1-1 模擬の根拠`n"
        'references/open-questions.md'="- 模擬の未確認事項`n"
    }
    New-MockZip $entries
}

function New-MockRenderFiles($Html,$Plan,$Formats) {
    $blocks=@(Get-MockBlocks $Html)
    $manifest=[ordered]@{schema=1;source_sha256=$Plan.source_sha256;artifacts=@();failed=@();mismatches=0}
    $wires=@()
    foreach ($format in $Formats) {
        $made=switch ($format) {
            'docx' { @{name='summary.docx';bytes=(New-MockOffice $blocks $true)} }
            'xlsx' { @{name='procedure.xlsx';bytes=(New-MockOffice $blocks $false)} }
            'md' { @{name='summary.md';bytes=(New-MockMarkdown $blocks)} }
            'skill_zip' {
                @{name='skill.zip';bytes=(New-MockSkill $Plan)}
                @{name='AGENT_INSTRUCTIONS_DRAFT.md';bytes=[Text.Encoding]::UTF8.GetBytes("登録前に確認する模擬の下書き`n")}
            }
        }
        foreach ($item in $made) {
            $plain=$item.name.EndsWith('.md')
            $wire=if ($plain) { $item.name } else { $item.name+'.b64.txt' }
            $manifest.artifacts+=[ordered]@{name=$item.name;bytes=$item.bytes.Length;sha256=(Get-MockHash $item.bytes);format=$format;wire=$wire;encoding=$(if ($plain) { 'identity' } else { 'base64' })}
            $wires+=@{name=$wire;bytes=$(if ($plain) { $item.bytes } else { [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($item.bytes)) })}
        }
    }
    $wires
    @{name='render-manifest.json.txt';bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-MockJson $manifest))}
}

function Get-MockReviewReply($Request,$Prompt) {
    $handoff=[regex]::Match($Prompt,'name,size,sha="([^"]+)",int\("[0-9,]+"[^\n]*,"([0-9a-fA-F]{64})"')
    if (!$handoff.Success -or !(Read-MockPack $Request $Prompt)) { return New-MockFailure R pack_sha }
    $raw=[Convert]::FromBase64String(([Text.Encoding]::ASCII.GetString((Get-MockAttachment $Request $handoff.Groups[1].Value)) -replace '\s',''))
    if ((Get-MockHash $raw) -cne $handoff.Groups[2].Value.ToLowerInvariant()) { return New-MockFailure R handoff_sha }
    $files=Expand-MockZip $raw
    $html=Get-MockText $files 'summary.html'
    $plan=Get-MockText $files 'render-plan.json.txt' | ConvertFrom-Json
    $formats=@($plan.requested | Where-Object { $_ -notin 'html','pdf' })
    $summary=@(New-MockSummaryFiles $html $plan)
    New-MockStageReply R (@($summary)+@(if ($formats.Count) { New-MockRenderFiles $html $plan $formats }))
}

function Get-MockConversionReply($Request,$Prompt) {
    $formats=[regex]::Match($Prompt,'render_outputs\.py summary\.html render-plan\.json\.txt ([a-z_,]+)').Groups[1].Value -split ','
    $html=[Text.Encoding]::UTF8.GetString((Get-MockAttachment $Request 'summary.html.txt'))
    $plan=[Text.Encoding]::UTF8.GetString((Get-MockAttachment $Request 'render-plan.json.txt')) | ConvertFrom-Json
    New-MockStageReply X @(New-MockRenderFiles $html $plan $formats)
}

function Get-MockPipelineReply($Request) {
    $prompt=([string]$Request.prompt).Replace("`r`n","`n")
    $stage=[regex]::Match($prompt,'ALLIN-([PASRX])-').Groups[1].Value
    switch -CaseSensitive ($stage) {
        'P' { Get-MockPlanReply $Request $prompt }
        'A' { Get-MockAnalysisReply $Request $prompt }
        'S' { Get-MockSummaryReply $Request $prompt }
        'R' { Get-MockReviewReply $Request $prompt }
        'X' { Get-MockConversionReply $Request $prompt }
        default { '{"ok":true}' }
    }
}

function Invoke-Job($Request,$Model) {
    $available=if ($session['Agent']) { $session.Models } else { $Shared.Models }
    if ($Model -notin $available) { throw (New-BridgeFailure model_unavailable model_not_in_menu) }
    if ($Request.prompt -eq 'mock:broken') { throw 'cdp_disconnected' }
    Save-BridgeConversation $session.Url
    Write-BridgeEvent submit
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'input-detail') {
        throw (New-BridgeFailure input_failed focus_not_editor @{stage='focus';plusState='ready';pageKind='chat'
            composerReady=$true;lexicalReady=$true;selectedModel=$true;activeIsEditor=$false;hasFocus=$true
            attempts=20;elapsedMs=2004;before=0;expected=198;firstDiff=-1;text='synthetic-private';note='https://invalid.test/x'})
    }
    if ($Request.prompt -in 'mock:service_busy','mock:input_failed') { throw $Request.prompt.Substring(5) }
    if ($Request.prompt -eq 'mock:reset-fail') { $session.ResetFail=$true }
    Start-MockScript $Request
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-limit' -and $Model -eq 'Limited') { throw 'model_limit' }
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-family' -and $Model -in ($env:COPILOT_BRIDGE_MOCK_LIMITED -split ',')) { throw 'model_limit' }
    $session.Truncated=$Request.prompt -eq 'mock:truncated'
    $session.Turns++
    $session.AttemptSent=$true
    Set-BridgeMark $context.Job Sent
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-family' -and $env:COPILOT_BRIDGE_MOCK_WEEKLY -eq $Model) { throw (New-BridgeLimitFailure @{limitScope='weekly'}) }
    if ($Request.prompt -match '^mock:delay=(\d+)') {
        $end=[datetime]::UtcNow.AddMilliseconds([int]$Matches[1])
        Publish-BridgeProgress 'partial'
        while ([datetime]::UtcNow -lt $end) { Assert-BridgeActive $context; Start-Sleep -Milliseconds 20 }
    }
    $session.Text=switch ($env:COPILOT_BRIDGE_MOCK_SCENARIO) {
        'turn-count' { [string]$session.Turns }
        { $_ -in 'echo-input','chat-api' } { $Request.text }
        'allin-pipeline' { Get-MockPipelineReply $Request }
        default { if ($env:COPILOT_BRIDGE_MOCK_REPLY) { $env:COPILOT_BRIDGE_MOCK_REPLY } else { '{"ok":true}' } }
    }
    $reply=Wait-BridgeResponse $Request @{text='';users=($session.Turns-1)} $Model
    Write-BridgeEvent complete
    $reply
}
function Dispose {
    $Shared.Browser.Child.Dispose()
    $Shared.Browser.Child=$null
}
function Stop-Running { Write-BridgeEvent stop }
function Close-BridgeTab {
    if ($session['Url']) { Write-BridgeEvent closeTab }
    $session.Url=$session.Text=$session.ConversationUrl=$null
    $session.Turns=0
}
