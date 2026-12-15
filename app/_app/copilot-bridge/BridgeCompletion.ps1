function Publish-BridgeProgress([string]$Text) {
    $job=$context.Job
    [Threading.Monitor]::Enter($job.SyncRoot)
    try {
        if ($Text) { $job.LastPartial=$Text }
        $job.View.partialText=$Text
        $job.View.charCount=$Text.Length
    } finally { [Threading.Monitor]::Exit($job.SyncRoot) }
}

function Find-BridgeEndMarker([string]$Text,[string]$Marker) {
    $index=$Text.LastIndexOf($Marker,[StringComparison]::Ordinal)
    if ($index -lt 0) { return -1 }
    $suffix=$Text.Substring($index+$Marker.Length)
    if ([regex]::IsMatch($suffix,'\A(?:\s|[*_`~"''」』）)\]】。.．、，,!:;！：；⁰¹²³⁴⁵⁶⁷⁸⁹]|\[[1-9][0-9]{0,2}\]|\([1-9][0-9]{0,2}\))*\z')) {
        return $index
    }
    return -1
}

function Complete-BridgeReply([string]$Text,$Completion) {
    $marker=$Completion['endMarker']
    $matched=$false
    if ($marker) {
        $cut=Find-BridgeEndMarker $Text $marker
        $matched=$cut -ge 0
        if (!$matched) { throw 'truncated' }
        $lineStart=$Text.LastIndexOfAny([char[]]"`r`n",$cut)+1
        if ([regex]::IsMatch($Text.Substring($lineStart,$cut-$lineStart),'\A[ \t>*_`"''「『（(\[【•・-]*\z')) {
            $cut=$lineStart
        }
        $Text=$Text.Substring(0,$cut).TrimEnd()
    }
    @{text=$Text;info=@{endMarkerMatched=$matched;truncated=$false;refused=$false;finishReason='stop'}}
}

function Read-BridgeResponseSnapshot {
    # Dynamic scope keeps automatic tab creation disabled only during these reads.
    $bridgeReadingResponse=$true
    while ($true) {
        try {
            $snapshot=Get-BridgeSnapshot
        } catch {
            if ($_.Exception.Message -cne 'cdp_disconnected') { throw }
            Assert-BridgeActive $context
            $streak=[int]$context.Job['SnapshotReconnectStreak']
            $total=[int]$context.Job['SnapshotReconnects']
            if ($streak -ge 3 -or $total -ge 8) { throw }
            $context.Job['SnapshotReconnectStreak']=$streak+1
            $context.Job['SnapshotReconnects']=$total+1
            for ($i=0; $i -lt 5; $i++) {
                Start-Sleep -Milliseconds 50
                Assert-BridgeActive $context
            }
            Restore-BridgeTabSocket
            Assert-BridgeActive $context
            continue
        }
        $context.Job['SnapshotReconnectStreak']=0
        return $snapshot
    }
}

function Wait-BridgeResponse($Request,$Before) {
    $previous=''
    $previousTool=''
    $changed=[Diagnostics.Stopwatch]::StartNew()
    $stable=[Diagnostics.Stopwatch]::StartNew()
    $reloaded=$false
    $limits=$Request.completion.timeouts
    $marker=$Request.completion.endMarker
    while ($true) {
        Assert-BridgeActive $context
        $snapshot=Read-BridgeResponseSnapshot
        $text=$snapshot.text
        if ($snapshot.users -le $Before.users -and $text -ceq $Before.text) { $text='' }
        if ($Request.artifacts.enabled -and $snapshot.users -gt $Before.users -and $snapshot.toolText -cne $previousTool) {
            $previousTool=$snapshot.toolText
            $changed.Restart()
            $stable.Restart()
        }
        if ($text -cne $previous) {
            Publish-BridgeProgress $text
            $changed.Restart()
            $stable.Restart()
            $previous=$text
        }
        if ($snapshot.limit) { throw 'model_limit' }
        if ($snapshot.security) { throw 'security_check' }
        if ($snapshot.blocked) { throw 'service_busy' }
        $markerMatched=$marker -and $text -and (Find-BridgeEndMarker $text $marker) -ge 0
        if ($snapshot.busy -or $snapshot.progress) { $stable.Restart() }
        elseif ($stable.ElapsedMilliseconds -ge $limits.stableMs) {
            if ($snapshot.refused) { throw 'refused' }
            if ($snapshot.truncated) { throw 'truncated' }
            if (!$text -and !$marker -and $previousTool -and $snapshot.users -gt $Before.users) {
                $parts=@{}
                $blocks=@(Read-BridgeGzipBlocks $previousTool $Request.artifacts.gzb64Prefixes $parts)
                if ($blocks.Count -or $parts.Count) { return $snapshot }
            }
            if ($text -and (!$marker -or $markerMatched)) { return $snapshot }
        }
        $incomplete=$marker -and $text -and !$snapshot.busy -and !$snapshot.progress -and
            !$markerMatched -and $stable.Elapsed.TotalSeconds -ge $limits.incompleteStopSec
        if ($incomplete -or $changed.Elapsed.TotalSeconds -ge $limits.stallSec) {
            if ($reloaded -or !$snapshot.conversation) {
                if ($incomplete) { throw 'truncated' }
                throw 'stall_timeout'
            }
            Restart-BridgeConversation
            $reloaded=$true
            $changed.Restart()
            $stable.Restart()
        }
        Start-Sleep -Milliseconds 120
    }
}
