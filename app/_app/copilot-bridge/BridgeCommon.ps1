Set-StrictMode -Version 2.0
$BridgeVersion = '0.2.7'
$BridgeStateDefault = [IO.Path]::Combine($env:LOCALAPPDATA,'vpack','copilot-bridge')
$BridgeProfileDefault = [IO.Path]::Combine($env:LOCALAPPDATA,'vpack','edge','copilot')
$BridgeOrigins = @('https://copilot.cloud.microsoft','https://m365.cloud.microsoft')

function Resolve-BridgeModelName([string]$Token,[string[]]$Names) {
    $pattern=switch -Regex ($Token.Trim()) {
        '^(claude:)?opus$' { '^(?:Claude\s+)?Opus\s+\d+(?:\.\d+)*$' }
        '^(claude:)?sonnet$' { '^(?:Claude\s+)?Sonnet\s+\d+(?:\.\d+)*$' }
        '^gpt[-:]sol$' { '^GPT-\d+(?:\.\d+)*\s+Sol$' }
        '^gpt(?::base|:latest)?$' { '^GPT-\d+(?:\.\d+)*$' }
        '^think[ -]deeper$' { '\bThink\s+Deeper\b' }
        default { return $Token }
    }
    $best=$Token
    $latest=$null
    foreach ($name in $Names) {
        if ($name -notmatch $pattern) { continue }
        $number=[regex]::Match($name,'\d+(?:\.\d+)*').Value
        if (!$number) {
            if (!$latest) { $best=$name }
            continue
        }
        if (!$number.Contains('.')) { $number+='.0' }
        $version=$null
        if ([version]::TryParse($number,[ref]$version) -and (!$latest -or $version -gt $latest)) {
            $latest=$version
            $best=$name
        }
    }
    return $best
}

function Get-BridgeMessage($Code) {
    switch ($Code) {
        'untrusted_origin' { '職場の Copilot を開いてください。' }
        'signin_required' { '職場アカウントでサインインしてください。' }
        'signin_timeout' { 'サインインが制限時間内に完了しませんでした。' }
        'timeout' { '制限時間を超えました。' }
        'ready' { '準備ができました。' }
        'security_check' { 'セキュリティ確認が表示されています。ブラウザーで確認を完了してください。' }
        'service_busy' { 'サービスが混雑しています。しばらく待ってから再試行してください。' }
        'busy' { '処理中です。' }
        'idle' { '待機中です。' }
        'warming' { '準備中です。' }
        default { '処理を完了できませんでした。' }
    }
}

function Remove-BridgeDirectory($Directory) {
    if (![IO.Directory]::Exists($Directory)) { return }
    $full = [IO.Path]::GetFullPath($Directory)
    $base = [IO.Path]::Combine([IO.Path]::GetTempPath(),'copilot-bridge') + '\'
    if (!$full.StartsWith($base,[StringComparison]::OrdinalIgnoreCase)) { throw 'unsafe_directory' }
    for ($item=[IO.DirectoryInfo]::new($full); $item -and $item.FullName.Length -ge $base.Length-1; $item=$item.Parent) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'unsafe_directory' }
    }
    foreach ($file in [IO.Directory]::EnumerateFiles($full)) {
        Invoke-BridgeFileOperation { [IO.File]::Delete($file) }
    }
    foreach ($child in [IO.Directory]::EnumerateDirectories($full)) { Remove-BridgeDirectory $child }
    Invoke-BridgeFileOperation { [IO.Directory]::Delete($full) }
}

function Get-BridgeMutexName($StateDir) {
    $name = 'Local\CopilotBridge.Host.v1'
    $path = [IO.Path]::GetFullPath($StateDir).TrimEnd('\').ToUpperInvariant()
    if ($path -eq $BridgeStateDefault) { return $name }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $name + '.' + [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($path))).Replace('-','') }
    finally { $sha.Dispose() }
}

function Get-BridgeProfileMutexName([string]$ProfileDir) {
    $path=[IO.Path]::GetFullPath($ProfileDir).TrimEnd('\').ToLowerInvariant()
    $sha=[Security.Cryptography.SHA1]::Create()
    try {
        $hash=$sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($path))
        'Local\allin-edge-profile-'+[BitConverter]::ToString($hash,0,8).Replace('-','')
    } finally { $sha.Dispose() }
}

function Get-BridgeProfileRegistryPath([string]$ProfileDir) {
    [IO.Path]::GetFullPath($ProfileDir).TrimEnd('\')+'.allin-jobs.json'
}

function Test-BridgeJobAlive($Entry) {
    $process=$null
    try {
        $process=Get-Process -Id ([int]$Entry.pid) -ErrorAction Stop
        return $process.StartTime.ToString('o') -ceq [string]$Entry.start
    } catch { return $false }
    finally { if ($process) { $process.Dispose() } }
}

function New-BridgeProfileEntry {
    $me=Get-Process -Id $PID -ErrorAction Stop
    try {
        # Allin matches the command-line port, even after Edge allocates a CDP endpoint.
        [pscustomobject]@{pid=$PID;start=$me.StartTime.ToString('o');port=0;app='copilot-bridge';since=(Get-Date).ToString('s')}
    } finally { $me.Dispose() }
}

function Update-BridgeProfileRegistry([string]$ProfileDir,[scriptblock]$Mutate,[ValidateRange(10000,30000)][int]$TimeoutMs=30000) {
    $path=Get-BridgeProfileRegistryPath $ProfileDir
    $mutex=[Threading.Mutex]::new($false,(Get-BridgeProfileMutexName $ProfileDir))
    $held=$false
    try {
        try { $held=$mutex.WaitOne($TimeoutMs) }
        catch [Threading.AbandonedMutexException] { $held=$true }
        if (!$held) { throw 'profile_in_use' }
        $rows=@()
        if ([IO.File]::Exists($path)) {
            $json=[IO.File]::ReadAllText($path,[Text.Encoding]::UTF8)
            try { $rows=ConvertFrom-Json -InputObject $json -ErrorAction Stop }
            catch { $rows=@() }
        }
        $live=@($rows | Where-Object { Test-BridgeJobAlive $_ })
        $updated=@(& $Mutate $live)
        [IO.File]::WriteAllText($path,(ConvertTo-Json -InputObject $updated -Depth 4),[Text.UTF8Encoding]::new($false))
        return $updated
    } finally {
        try { if ($held) { $mutex.ReleaseMutex() } }
        finally { $mutex.Dispose() }
    }
}

function Enter-BridgeEdgeProfile([string]$ProfileDir,$Context,[int]$WaitSec=30) {
    $path=Get-BridgeProfileRegistryPath $ProfileDir
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    $entry=New-BridgeProfileEntry
    $watch=[Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        Assert-BridgeActive $Context
        $remaining=$WaitSec*1000-$watch.ElapsedMilliseconds
        if ($remaining -le 0) { throw 'profile_in_use' }
        $lockMs=[Math]::Max(10000L,[Math]::Min(30000L,$remaining))
        $jobs=@(Update-BridgeProfileRegistry $ProfileDir -TimeoutMs $lockMs -Mutate {
            param($live)
            $others=@($live | Where-Object { [int]$_.pid -ne $PID })
            if ($others.Count) { return $others }
            if ($watch.Elapsed.TotalSeconds -ge $WaitSec) { throw 'profile_in_use' }
            Assert-BridgeActive $Context
            return $entry
        })
        if ($jobs.Count -eq 1 -and $jobs[0].pid -eq $PID) { return }
        $remaining=$WaitSec*1000-$watch.ElapsedMilliseconds
        if ($remaining -le 0) { throw 'profile_in_use' }
        Assert-BridgeActive $Context
        Start-Sleep -Milliseconds ([Math]::Min(1000L,$remaining))
    }
}

function Exit-BridgeEdgeProfile([string]$ProfileDir) {
    try {
        $null=Update-BridgeProfileRegistry $ProfileDir {
            param($live)
            $live | Where-Object { [int]$_.pid -ne $PID }
        } -TimeoutMs 10000
    } catch {
        Write-Warning 'Profile registry cleanup failed'
    }
}

function New-BridgeHex([int]$Size) {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = [byte[]]::new($Size)
        $rng.GetBytes($bytes)
        [BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant()
    } finally { $rng.Dispose() }
}

function Test-BridgeProcess([int]$ProcessId,[datetime]$Started) {
    $p = $null
    try {
        $p = [Diagnostics.Process]::GetProcessById($ProcessId)
        if ($p.HasExited -ne $false) { return $false }
        $start = $p.StartTime
        return $null -ne $start -and $start.ToUniversalTime() -eq $Started.ToUniversalTime()
    } catch {
        # An inaccessible process cannot establish ownership of a discovery record or lease.
        return $false
    } finally { if ($p) { $p.Dispose() } }
}

function Update-BridgeDeadline($Deadline,$Previous,$Now) {
    $delta = $Now - $Previous
    if ($delta.TotalSeconds -gt 45) { return $Deadline.Add($delta) }
    $Deadline
}

function Assert-BridgeActive([Parameter(Mandatory)][hashtable]$Context) {
    if ($Context.Shared.Exit -or ($Context.Job -and $Context.Job.Cancel)) { throw 'cancelled' }
    $now = [datetime]::UtcNow
    $Context.Clock.End = Update-BridgeDeadline $Context.Clock.End $Context.Clock.Last $now
    $Context.Clock.Last = $now
    if ($now -ge $Context.Clock.End) { throw 'timeout' }
}

function Invoke-BridgeFileOperation([scriptblock]$Operation) {
    for ($attempt=0; ; $attempt++) {
        try { & $Operation; return }
        catch [UnauthorizedAccessException],[IO.IOException] {
            if ($attempt -ge 8) { throw }
            Start-Sleep -Milliseconds (10 -shl $attempt)
        }
    }
}

function Read-BridgeText($Path) {
    $stream = [IO.File]::Open($Path,'Open','Read',([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
        $reader = [IO.StreamReader]::new($stream,[Text.Encoding]::UTF8)
        try { $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

function Write-BridgeState($Path,$Value) {
    $tmp = "$Path.$(New-BridgeHex 12)"
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','Allow'))
    try {
        $file = [IO.File]::Create($tmp,4096,[IO.FileOptions]::None,$acl)
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
            $file.Write($bytes,0,$bytes.Length)
        } finally { $file.Dispose() }
        Invoke-BridgeFileOperation {
            if ([IO.File]::Exists($Path)) {
                [IO.File]::SetAccessControl($Path,$acl)
                [IO.File]::Replace($tmp,$Path,[NullString]::Value)
            } else { [IO.File]::Move($tmp,$Path) }
        }
    } finally { [IO.File]::Delete($tmp) }
}

function Get-BridgeOrigin([string]$Url) {
    $uri = $null
    if (![uri]::TryCreate($Url,[UriKind]::Absolute,[ref]$uri) -or $uri.UserInfo -or
        $uri.Scheme -ne 'https' -or $uri.Port -ne 443) { throw 'untrusted_origin' }
    if ($uri.Host -in 'login.microsoftonline.com','login.microsoft.com','login.windows.net','login.live.com') {
        throw 'signin_required'
    }
    $origin = $uri.GetLeftPart([UriPartial]::Authority)
    if ($origin -notin $BridgeOrigins) { throw 'untrusted_origin' }
    $origin
}

function Get-BridgeConversationUrl($Url) {
    if ($Url -isnot [string] -or $Url -match '[\s\\]') { throw 'invalid_resume' }
    try { $origin=Get-BridgeOrigin $Url }
    catch { throw 'untrusted_origin' }
    $uri=[uri]$Url
    if ($uri.AbsolutePath -cnotmatch '^/chat/conversation/[a-zA-Z0-9_-]+/?$') { throw 'invalid_resume' }
    $origin+$uri.AbsolutePath
}

function Save-BridgeConversation($Url) {
    try { $verified=Get-BridgeConversationUrl $Url }
    catch {
        if ($_.Exception.Message -eq 'invalid_resume') { return }
        throw
    }
    $session.ConversationUrl=$verified
    if ($context.Job) {
        $context.Job.View.conversationUrl=$verified
        if ($context.Job['Chat']) { $context.Job.Chat.ConversationUrl=$verified }
    }
}

function ConvertTo-BridgePrompt([string]$Prompt,[string]$ContextText,[ValidateSet('raw','sanitize')][string]$Mode='raw') {
    if ($Mode -eq 'raw') {
        if ($ContextText) { return $Prompt + [Environment]::NewLine + $ContextText }
        return $Prompt
    }
    $plain = $Prompt.Replace([char]96,[char]0xff40).Replace('**','')
    $plain = $plain -replace '(?m)^([ \t]*)([0-9]+)\.(?=[ \t])','$1$2．'
    $plain = $plain -replace '(?m)^[ \t]*(?:#{1,6}|[-*+>])[ \t]+','・'
    $plain = $plain.Replace('](', '］(')
    if ($ContextText) {
        $json = $ContextText.Replace('*','\u002a').Replace('_','\u005f').Replace('~','\u007e').Replace('](', '\u005d(').Replace([string][char]96,'\u0060')
        $plain += [Environment]::NewLine + $json
    }
    $plain
}

function Get-BridgeElapsedSeconds($Timer) {
    $Timer.Elapsed.TotalSeconds
}

function Split-BridgePrompt([string]$Text,[ValidateRange(2,2147483647)][int]$Size) {
    for ($i=0; $i -lt $Text.Length; $i+=$n) {
        $n = [Math]::Min($Size,$Text.Length-$i)
        if ($i+$n -lt $Text.Length) {
            $chunk=$Text.Substring($i,$n)
            if ($chunk.EndsWith("`r") -and $Text[$i+$n] -eq "`n") { $chunk=$chunk.Substring(0,$n-1) }
            $last=$chunk.LastIndexOfAny([char[]]"`r`n")
            if ($last -ge 0) { $n=$last+1 }
            elseif ($chunk.Length -lt $n) { $n=$chunk.Length }
            elseif ($Text[$i+$n] -notin "`r","`n") {
                $space=$chunk.LastIndexOfAny([char[]]" `t")
                if ($space -gt 0 -and $chunk.Substring(0,$space).Trim().Length) { $n=$space+1 }
                elseif (!$chunk.Trim().Length) {
                    # A single indent can exceed the chunk budget.
                    while ($i+$n -lt $Text.Length -and $Text[$i+$n] -in ' ',"`t") { $n++ }
                }
            }
        }
        if ([char]::IsHighSurrogate($Text[$i+$n-1])) { $n-- }
        if (!$n) { throw 'invalid_utf16' }
        $Text.Substring($i,$n)
    }
}

function Get-BridgeArtifactName([string]$Link) {
    $name = [IO.Path]::GetFileName([uri]::UnescapeDataString($Link.Split([char[]]'?#')[0]).Replace(':','_'))
    $name = ($name -replace '[<>"/\\|?*\x00-\x1f]','_').TrimEnd(' ','.')
    if (!$name -or $name -match '^(con|prn|aux|nul|com\d|lpt\d)(\.|$)') { throw 'invalid_artifact' }
    $name
}

function Get-BridgeArtifactPath($Directory,[string]$Link) {
    $name = Get-BridgeArtifactName $Link
    $path = [IO.Path]::Combine($Directory,$name)
    for ($number=2; [IO.File]::Exists($path) -or [IO.Directory]::Exists($path); $number++) {
        $next = '{0} ({1}){2}' -f [IO.Path]::GetFileNameWithoutExtension($name),$number,[IO.Path]::GetExtension($name)
        $path = [IO.Path]::Combine($Directory,$next)
    }
    $path
}

function ConvertFrom-BridgeReplyJson([string]$Text) {
    $start = $Text.IndexOf('{')
    $depth = 0
    $quoted = $false
    $escaped = $false
    for ($i=$start; $i -ge 0 -and $i -lt $Text.Length; $i++) {
        $ch = $Text[$i]
        if ($escaped) { $escaped=$false; continue }
        if ($quoted -and $ch -eq '\') { $escaped=$true; continue }
        if ($ch -eq '"') { $quoted=!$quoted; continue }
        if ($quoted) { continue }
        if ($ch -eq '{') { $depth++ }
        if ($ch -eq '}') {
            $depth--
            if (!$depth) { return ConvertFrom-Json -InputObject $Text.Substring($start,$i-$start+1) -ErrorAction Stop }
        }
    }
    throw 'invalid_json'
}
