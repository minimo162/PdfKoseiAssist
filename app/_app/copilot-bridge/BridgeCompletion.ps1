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
    $restore=$false
    while ($true) {
        try {
            if ($restore) {
                Restore-BridgeTabSocket
                Assert-BridgeActive $context
            }
            $snapshot=Get-BridgeSnapshot
        } catch {
            if ($_.Exception.Message -cne 'cdp_disconnected') { throw }
            # Cancellation can reach worker cleanup before the first retry.
            $streak=1+[int]$context.Job['SnapshotReconnectStreak']
            $context.Job['SnapshotReconnectStreak']=$streak
            Assert-BridgeActive $context
            if ($_.Exception.Data['BridgeSubreason'] -ceq 'tab_absent') { throw }
            $total=[int]$context.Job['SnapshotReconnects']
            if ($streak -gt 3 -or $total -ge 8) { throw }
            $context.Job['SnapshotReconnects']=$total+1
            for ($i=0; $i -lt 5; $i++) {
                Start-Sleep -Milliseconds 50
                Assert-BridgeActive $context
            }
            $restore=$true
            continue
        }
        $context.Job['SnapshotReconnectStreak']=0
        return $snapshot
    }
}

function Wait-BridgeResponse($Request,$Before,$Model=$null) {
    $previous=''
    $previousTool=''
    $previousActivity=''
    $activityChanged=[Diagnostics.Stopwatch]::StartNew()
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
        $newTurn=$snapshot.users -gt $Before.users
        $activityHash=''
        $activityLen=0
        if ($snapshot -is [hashtable]) {
            $activityHash=$snapshot['activityHash']
            $activityLen=$snapshot['activityLen']
        } elseif ($snapshot.PSObject.Properties['activityHash']) {
            $activityHash=$snapshot.activityHash
            $activityLen=$snapshot.activityLen
        }
        if ($newTurn -and $activityHash -cne $previousActivity) {
            $previousActivity=$activityHash
            $activityChanged.Restart()
        }
        $toolText=if ($snapshot -is [hashtable]) { [string]$snapshot['toolText'] }
            elseif ($snapshot.PSObject.Properties['toolText']) { [string]$snapshot.toolText }
        if ($newTurn -and $toolText -cne $previousTool) {
            $previousTool=$toolText
            $changed.Restart()
            $stable.Restart()
        }
        if ($text -cne $previous) {
            Publish-BridgeProgress $text
            $changed.Restart()
            $stable.Restart()
            $previous=$text
        }
        if ($snapshot.limit -and $Model -cne 'Auto') { throw 'model_limit' }
        if ($snapshot.security) { throw 'security_check' }
        if ($snapshot.blocked) { throw 'service_busy' }
        $markerMatched=$marker -and $text -and (Find-BridgeEndMarker $text $marker) -ge 0
        if ($snapshot.busy -or $snapshot.progress) { $stable.Restart() }
        elseif ($stable.ElapsedMilliseconds -ge $limits.stableMs) {
            if ($snapshot.refused) { throw 'refused' }
            if ($snapshot.truncated) { throw 'truncated' }
            if ($Request.artifacts.enabled -and !$text -and !$marker -and $previousTool -and $snapshot.users -gt $Before.users) {
                $parts=@{}
                $blocks=@(Read-BridgeGzipBlocks $previousTool $Request.artifacts.gzb64Prefixes $parts)
                if ($blocks.Count -or $parts.Count) { return $snapshot }
            }
            if ($text -and (!$marker -or $markerMatched)) { return $snapshot }
        }
        $incomplete=$marker -and $text -and !$snapshot.busy -and !$snapshot.progress -and
            !$markerMatched -and $stable.Elapsed.TotalSeconds -ge $limits.incompleteStopSec
        $generating=$snapshot.busy -or $snapshot.progress -or
            ($newTurn -and !$text -and $activityLen -gt 0 -and $activityChanged.Elapsed.TotalSeconds -lt $limits.stallSec)
        $quiet=$changed.Elapsed.TotalSeconds
        $stuck=[double]$limits.stuckSec
        $stalled=if ($generating) {
            $quiet -ge $stuck -and ($activityChanged.Elapsed.TotalSeconds -ge $stuck -or
                $quiet -ge [Math]::Min([double]$limits.totalSec,3.0*$stuck))
        } else { $quiet -ge $limits.stallSec }
        if ($incomplete -or $stalled) {
            if ($reloaded -or !$snapshot.conversation) {
                if ($incomplete) { throw 'truncated' }
                throw 'stall_timeout'
            }
            Restart-BridgeConversation
            $reloaded=$true
            $activityChanged.Restart()
            $changed.Restart()
            $stable.Restart()
        }
        Start-Sleep -Milliseconds 120
    }
}
