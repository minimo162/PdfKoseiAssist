function Save-BridgeArtifact($Directory,$Name,[byte[]]$Bytes,$Stage) {
    $path=Get-BridgeArtifactPath $Directory $Name
    $stream=[IO.File]::Open($path,'CreateNew','Write')
    try { $stream.Write($Bytes,0,$Bytes.Length) } finally { $stream.Dispose() }
    @{path=$path;size=$Bytes.LongLength;sha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash;stage=$Stage}
}

function Copy-BridgeArtifacts($Files,$Directory) {
    try {
        $directoryPath=Resolve-BridgeSaveDirectory $Directory
        $guard=[CopilotBridge.ArtifactDirectory]::new($directoryPath)
        try {
            foreach ($file in $Files) {
                Assert-BridgeActive $context
                $target=Get-BridgeArtifactPath $directoryPath ([uri]::EscapeDataString([IO.Path]::GetFileName($file.path)))
                $source=[IO.File]::OpenRead($file.path)
                try {
                    $output=[IO.File]::Open($target,'CreateNew','Write','None')
                    try { $source.CopyTo($output) } finally { $output.Dispose() }
                } finally { $source.Dispose() }
            }
        } finally { $guard.Dispose() }
    } catch {
        if ($_.Exception.Message -in 'timeout','cancelled') { throw }
        throw 'invalid_artifact'
    }
}

function Expand-BridgeArtifact($Data) {
    $source=[IO.MemoryStream]::new([Convert]::FromBase64String($Data))
    $gzip=[IO.Compression.GZipStream]::new($source,[IO.Compression.CompressionMode]::Decompress)
    $output=[IO.MemoryStream]::new()
    try {
        $buffer=[byte[]]::new(65536)
        while (($n=$gzip.Read($buffer,0,$buffer.Length)) -gt 0) {
            if ($output.Length+$n -gt 250MB) { throw 'invalid_artifact' }
            $output.Write($buffer,0,$n)
        }
        return ,$output.ToArray()
    } finally { $gzip.Dispose();$source.Dispose();$output.Dispose() }
}

function Test-BridgeGzipPrefix($Prefix,$Prefixes) {
    $Prefix -cin $Prefixes -or ('ALLIN-' -cin $Prefixes -and $Prefix -cmatch '^ALLIN-[A-Z0-9-]+-GZB64$')
}

function Read-BridgeGzipBlocks($Text,$Prefixes,$Parts) {
    $open=$null
    $ready=@{}
    foreach ($group in $Parts.Values) {
        if ($group.Chunks.Count -eq $group.Total -and (Test-BridgeGzipPrefix $group.Prefix $Prefixes)) {
            $ready[$group.Name]=$true
            @{Name=$group.Name;Data=($group.Chunks[1..$group.Total] -join '');Multipart=$true}
        }
    }
    foreach ($raw in ($Text -split '\r?\n')) {
        $line=$raw.Trim()
        if ($open) {
            if ($line -ceq $open.End) {
                $piece=$open.Data.ToString()
                $group=$Parts[$name]
                if (!$piece -or ($group.Chunks.ContainsKey($index) -and $group.Chunks[$index] -cne $piece)) { throw 'invalid_artifact' }
                $group.Chunks[$index]=$piece
                if ($group.Chunks.Count -eq $count -and !$ready.ContainsKey($name)) {
                    $ready[$name]=$true
                    @{Name=$name;Data=($group.Chunks[1..$count] -join '');Multipart=$true}
                }
                $open=$null
            } elseif ($line -cmatch '^[a-zA-Z0-9+/]+=*$') { [void]$open.Data.Append($line) }
            else { throw 'invalid_artifact' }
            continue
        }
        if ($line -cnotmatch '^(\S+)\s+(?:name=)?([^\s\\/]+)\s+(\S+)$') { continue }
        $prefix,$name,$payload=$Matches[1],$Matches[2],$Matches[3]
        if (!(Test-BridgeGzipPrefix $prefix $Prefixes)) { continue }
        if ($payload -cmatch '^([1-9]\d?)/([1-9]\d?)$') {
            $index,$count=[int]$Matches[1],[int]$Matches[2]
            if ($index -gt $count -or $count -gt 64) { throw 'invalid_artifact' }
            if (!$Parts.ContainsKey($name)) {
                $Parts[$name]=@{Name=$name;Total=$count;Chunks=@{};Prefix=$prefix}
            }
            $group=$Parts[$name]
            if ($count -ne $group.Total -or $prefix -cne $group.Prefix) { throw 'invalid_artifact' }
            $open=@{Data=[Text.StringBuilder]::new();End="$prefix-END $name $payload"}
        } elseif ($payload -cmatch '^[a-zA-Z0-9+/]+=*$') { @{Name=$name;Data=$payload} }
    }
    if ($open) { throw 'invalid_artifact' }
}

function Get-BridgePartialArtifacts($Parts,$Prefixes) {
    foreach ($group in $Parts.Values) {
        if (!(Test-BridgeGzipPrefix $group.Prefix $Prefixes)) { continue }
        @{name=$group.Name;totalParts=$group.Total;receivedParts=@($group.Chunks.Keys | Sort-Object)
          missingParts=@(1..$group.Total | Where-Object { !$group.Chunks.ContainsKey($_) })}
    }
}

function Receive-BridgeArtifacts($Snapshot,$Directory,$Config,$Session,$Delivered) {
    if (!$Session.ContainsKey('FailedLinks')) { $Session.FailedLinks=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal) }
    if (!$Session.ContainsKey('PartialArtifacts')) { $Session.PartialArtifacts=@{} }
    $blocks=@(Read-BridgeGzipBlocks $Snapshot.text $Config.gzb64Prefixes $Session.PartialArtifacts)
    $toolText=if ($Snapshot -is [hashtable]) { $Snapshot['toolText'] }
        elseif ($Snapshot.PSObject.Properties['toolText']) { $Snapshot.toolText }
    if ($toolText) { $blocks+=@(Read-BridgeGzipBlocks $toolText $Config.gzb64Prefixes $Session.PartialArtifacts) }
    $found=@()
    $excluded=@(foreach ($literal in $Config['excludeNames']) {
        Get-BridgeArtifactName ([uri]::EscapeDataString($literal))
    })
    $names=@()
    $satisfied=$false
    $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($kind in 'share','fetch','download') {
        foreach ($link in $Snapshot.links) {
            if ($found.Count -ge $Config.maxCount) { break }
            if ($link.kind -ne $kind) { continue }
            $canonical=Get-BridgeArtifactName $link.name
            if ($canonical -in $excluded) { $satisfied=$true;continue }
            if ($canonical -in $names -or !$seen.Add($link.href)) { continue }
            if ($kind -eq 'fetch' -and $Session.FailedLinks.Contains($link.href)) { continue }
            $data=Receive-BridgeLink $link $Directory
            if ($null -ne $data) {
                $found+=Save-BridgeArtifact $Directory $link.name $data $kind
                $names+=$canonical
            } elseif ($kind -eq 'fetch') { [void]$Session.FailedLinks.Add($link.href) }
        }
    }
    $completed=@()
    foreach ($block in $blocks) {
        $canonical=Get-BridgeArtifactName $block.Name
        if ($canonical -in $excluded) { $satisfied=$true;continue }
        if ($canonical -notin $names) {
            if ($found.Count -ge $Config.maxCount) { continue }
            $found+=Save-BridgeArtifact $Directory $block.Name (Expand-BridgeArtifact $block.Data) gzb64
            $names+=$canonical
        }
        if ($block['Multipart']) { $completed+=$block.Name }
    }
    $pending=@(Get-BridgePartialArtifacts $Session.PartialArtifacts $Config.gzb64Prefixes)
    if (!$found.Count -and !$pending.Count -and $Config['inlineJsonFallback']) {
        $name=if ($Config.expectedNames.Count) { $Config.expectedNames[0] } else { 'result.json' }
        $encoded=[uri]::EscapeDataString($name)
        $canonical=Get-BridgeArtifactName $encoded
        if ($canonical -in $excluded) { $satisfied=$true }
        else {
            $obj=$null
            try { $obj=ConvertFrom-BridgeReplyJson $Snapshot.text }
            catch { if (!$Config['allowPartial'] -or $_.Exception.Message -ne 'invalid_json') { throw } }
            if ($obj -and $obj.PSObject.Properties['artifact']) {
                $content=ConvertTo-Json -InputObject $obj.artifact -Depth 64 -Compress
                $found+=Save-BridgeArtifact $Directory $encoded ([Text.Encoding]::UTF8.GetBytes($content)) inlineJson
                $names+=$canonical
            }
        }
    }
    $pendingNames=@($pending | ForEach-Object { Get-BridgeArtifactName $_.name })
    $missing=@(foreach ($literal in $Config.expectedNames) {
        $canonical=Get-BridgeArtifactName ([uri]::EscapeDataString($literal))
        if ($canonical -in $excluded) { $satisfied=$true;continue }
        if ($canonical -notin $names -and $canonical -notin $pendingNames) { $literal }
    })
    if (!$Config['allowPartial'] -and ($missing.Count -or (!$found.Count -and !$pending.Count -and !$satisfied))) {
        throw 'artifact_missing'
    }
    foreach ($name in $completed) {
        if ($null -ne $Delivered) { $Delivered.Add($name) }
        else { $Session.PartialArtifacts.Remove($name) }
    }
    @{files=$found;missing=$missing}
}
