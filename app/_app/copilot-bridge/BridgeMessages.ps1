# 会話形式の入力（messages・system）と、構造を指定した出力（responseFormat）を扱う。
# ここで足すのは区切りの見出しと JSON の指示文だけで、呼び出し元の本文は 1 文字も変えない。

$BridgeMessageRoles='system','developer','user','assistant'

function Initialize-BridgeJson {
    if ('CopilotBridge.BridgeJson' -as [type]) { return }
    Add-Type -TypeDefinition (Read-BridgeText "$PSScriptRoot\BridgeJson.cs")
}

function ConvertTo-BridgeMessageFile($File) {
    if ($File -isnot [pscustomobject]) { throw 'unsupported_content_part' }
    $known=@{}
    foreach ($p in $File.PSObject.Properties) {
        if ($null -eq $p.Value) { continue }
        # file_data や file_id など、中身を受け取る形には対応しない。
        if ($p.Name -cnotin 'path','url','name','filename') { throw 'unsupported_content_part' }
        if ($p.Value -isnot [string]) { throw 'invalid_files' }
        $known[$p.Name]=$p.Value
    }
    if ($known.ContainsKey('path') -eq $known.ContainsKey('url')) { throw 'invalid_files' }
    $label=if ($known.ContainsKey('name')) { $known.name } else { $known['filename'] }
    if ($known.ContainsKey('path')) {
        # 手元のファイルは別名を付けて送れない。違う名前の指定を黙って捨てない。
        if ($label -and $label -ine $known.path.Split([char[]]'\/')[-1]) { throw 'invalid_files' }
        return [pscustomobject]@{path=$known.path}
    }
    if ($label) { return [pscustomobject]@{url=$known.url;name=$label} }
    [pscustomobject]@{url=$known.url}
}

function Read-BridgeMessage($Message) {
    if ($Message -isnot [pscustomobject]) { throw 'invalid_job' }
    foreach ($p in $Message.PSObject.Properties) {
        if ($p.Name -cin 'role','content','name' -or $null -eq $p.Value) { continue }
        if ($p.Value -is [array] -and !$p.Value.Count) { continue }
        throw 'invalid_job'
    }
    $role=Get-BridgeField $Message role
    if ($role -isnot [string] -or $role -cnotin $BridgeMessageRoles) { throw 'invalid_job' }
    $content=Get-BridgeField $Message content
    $text=[Text.StringBuilder]::new()
    $files=[Collections.Generic.List[object]]::new()
    if ($content -is [string]) { [void]$text.Append($content) }
    elseif ($content -is [array]) {
        foreach ($part in $content) {
            if ($part -isnot [pscustomobject]) { throw 'unsupported_content_part' }
            $type=Get-BridgeField $part type
            foreach ($p in $part.PSObject.Properties) {
                if ($p.Name -cnotin 'type',$type -and $null -ne $p.Value) { throw 'unsupported_content_part' }
            }
            if ($type -ceq 'text') {
                $value=Get-BridgeField $part text
                if ($value -isnot [string]) { throw 'invalid_job' }
                [void]$text.Append($value)
            } elseif ($type -ceq 'file' -and $role -ceq 'user') { $files.Add((ConvertTo-BridgeMessageFile (Get-BridgeField $part file))) }
            else { throw 'unsupported_content_part' }
        }
    } elseif ($null -ne $content -or $role -cne 'assistant') { throw 'invalid_job' }
    @{role=$role;text=$text.ToString();files=$files}
}

# Continuing は、同じ画面に前の会話が残っているとき。履歴とシステム指示は画面にあるので、最後の回答より後ろの依頼だけを送る。
function ConvertTo-BridgeMessagesPrompt($Messages,$System,[bool]$Continuing) {
    if ($Messages -isnot [array] -or !$Messages.Count) { throw 'invalid_job' }
    if ($null -ne $System -and $System -isnot [string]) { throw 'invalid_job' }
    $rules=[Collections.Generic.List[string]]::new()
    if ($System) { $rules.Add($System) }
    $turns=[Collections.Generic.List[object]]::new()
    foreach ($message in $Messages) {
        $item=Read-BridgeMessage $message
        if ($item.role -cin 'system','developer') { if ($item.text) { $rules.Add($item.text) } }
        elseif ($item.role -ceq 'user' -or $item.text) { $turns.Add($item) }
    }
    $split=0
    for ($i=0;$i -lt $turns.Count;$i++) { if ($turns[$i].role -ceq 'assistant') { $split=$i+1 } }
    $asks=@(for ($i=$split;$i -lt $turns.Count;$i++) { $turns[$i] })
    if (!$asks.Count -or !(($asks | ForEach-Object { $_.text }) -join '').Trim()) { throw 'invalid_job' }
    $break="`n`n"
    $ask=@($asks | ForEach-Object { $_.text }) -join $break
    $used=if ($Continuing) { $asks } else { $turns }
    $files=@(foreach ($item in $used) { foreach ($file in $item.files) { $file } })
    if ($Continuing -or (!$rules.Count -and $turns.Count -eq 1)) { return @{prompt=$ask;files=$files} }
    $sections=[Collections.Generic.List[string]]::new()
    if ($rules.Count) { $sections.Add("【システム指示】`n"+($rules -join $break)) }
    if ($split) {
        $history=@(for ($i=0;$i -lt $split;$i++) {
            $label=if ($turns[$i].role -ceq 'user') { '【ユーザー】' } else { '【アシスタント】' }
            "$label`n"+$turns[$i].text
        })
        $sections.Add("【これまでの会話】`n"+($history -join $break))
    }
    $sections.Add("【今回の依頼】`n$ask")
    @{prompt=($sections -join $break);files=$files}
}

# 文字列でも OpenAI 互換のオブジェクトでも受け取り、kind と、検査できる形にした schema へそろえる。
function Resolve-BridgeResponseFormat($Value) {
    $kind=$Value
    $schema=$null
    if ($Value -is [pscustomobject]) {
        $kind=Get-BridgeField $Value type
        foreach ($p in $Value.PSObject.Properties) {
            if ($p.Name -cnotin 'type','json_schema','schema' -and $null -ne $p.Value) { throw 'invalid_job' }
        }
        $schema=Get-BridgeField $Value schema
        $named=Get-BridgeField $Value json_schema
        if ($null -ne $named) {
            if ($named -isnot [pscustomobject]) { throw 'unsupported_json_schema' }
            foreach ($p in $named.PSObject.Properties) {
                if ($p.Name -cnotin 'name','schema','strict','description' -and $null -ne $p.Value) { throw 'unsupported_json_schema' }
            }
            $schema=Get-BridgeField $named schema
        }
    }
    if ($kind -isnot [string] -or $kind -cnotin 'text','markdown','json_object','json_schema') { throw 'invalid_job' }
    if ($kind -cne 'json_schema') {
        if ($null -ne $schema) { throw 'invalid_job' }
        return @{kind=$kind;schema=$null}
    }
    if ($schema -isnot [pscustomobject]) { throw 'unsupported_json_schema' }
    Initialize-BridgeJson
    try { $rules=[CopilotBridge.BridgeJson]::Parse((ConvertTo-Json -InputObject $schema -Depth 64 -Compress)) }
    catch { throw 'unsupported_json_schema' }
    if (![CopilotBridge.BridgeJson]::IsSupportedSchema($rules)) { throw 'unsupported_json_schema' }
    @{kind=$kind;schema=$rules}
}

function Test-BridgeJsonFormat($Format) { $null -ne $Format -and $Format.kind -cin 'json_object','json_schema' }

function Get-BridgeJsonInstruction($Format) {
    if (!(Test-BridgeJsonFormat $Format)) { return '' }
    $text='出力は有効な JSON を 1 つだけ、json のコードブロックに入れて返してください。前置き、後書き、説明、コメントは不要です。'
    if ($Format.kind -ceq 'json_object') { return $text+'いちばん外側はオブジェクトにしてください。' }
    $text+"次の JSON Schema の構造に従ってください。`n"+[CopilotBridge.BridgeJson]::Write($Format.schema)
}

# JSON を探す場所を、確かな順に返す。
function Get-BridgeJsonSources($CodeBlocks,[string]$Markdown,[string]$Text) {
    $blocks=@($CodeBlocks | Where-Object { $null -ne $_ })
    $named=@($blocks | Where-Object { (Get-BridgeField $_ language '') -match '\Ajson' })
    if ($named.Count) { Get-BridgeField $named[0] code '' }
    elseif ($blocks.Count) { Get-BridgeField $blocks[0] code '' }
    # 画面が URL を自動でリンクにした分は、元の文字列へ戻す。
    foreach ($source in $Markdown,$Text) { [regex]::Replace($source,'\[(https?://[^\]\s]+)\]\(\1/?\)','$1') }
}

# 条件に合う JSON が 1 種類に決まったときだけ返す。同じものが 2 回書かれているのは構わないが、違うものが並んでいたら選ばない。
function Resolve-BridgeJsonReply($Format,$CodeBlocks,[string]$Markdown,[string]$Text,[int]$PendingCode=0) {
    Initialize-BridgeJson
    $seen=@{parsed=0;matched=0}
    foreach ($source in @(Get-BridgeJsonSources $CodeBlocks $Markdown $Text)) {
        if (!$source) { continue }
        # 引用符がすべて印刷用の形に変わっているときだけ、元の形へ戻す。
        if (!$source.Contains('"')) { $source=$source -replace '[\u201C-\u201F]','"' }
        try { $values=@(,[CopilotBridge.BridgeJson]::Parse($source)) }
        catch [FormatException] { $values=[CopilotBridge.BridgeJson]::Find($source) }
        $matched=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
        foreach ($value in $values) {
            $seen.parsed++
            if ($Format.kind -ceq 'json_object') {
                if ($value -isnot [Collections.Generic.Dictionary[string,object]]) { continue }
            } elseif (![CopilotBridge.BridgeJson]::Validate($value,$Format.schema)) { continue }
            $json=[CopilotBridge.BridgeJson]::Write($value)
            $matched[$json]=@{json=$json;value=$value}
        }
        if ($matched.Count -eq 1) { return @($matched.Values)[0] }
        $seen.matched+=$matched.Count
    }
    $reason=if ($seen.matched) { 'json_ambiguous' } elseif ($seen.parsed) { 'json_mismatch' }
        elseif ("$Markdown$Text" -match '[{\[]') { 'json_syntax' } else { 'json_absent' }
    # 本文は残さず、どんな形で届いたかだけを数で残す。
    $all="$Markdown`n$Text"
    throw (New-BridgeFailure invalid_json_output $reason @{
        blocks=@($CodeBlocks | Where-Object { $null -ne $_ }).Count;pendingCode=$PendingCode;textLen=$Text.Length;markdownLen=$Markdown.Length
        parsed=$seen.parsed;matched=$seen.matched;hasBrace=$all.Contains('{');hasQuote=$all.Contains('"')
        hasCurlyQuote=$all -match '[\u201C-\u201F]';hasHiddenSpace=$all -match '[\u00A0\u200B-\u200D\u2060\uFEFF]'})
}
