function Publish-BridgeProgress([string]$Text,[string]$Markdown='') {
    $job=$context.Job
    [Threading.Monitor]::Enter($job.SyncRoot)
    try {
        $view=$job.View
        if ($Text) {
            $job.LastPartial=$Text
            $job.LastPartialMarkdown=$Markdown
        }
        if ([string]$view['partialText'] -cne $Text -or [string]$view['partialMarkdown'] -cne $Markdown) {
            $view.progressSeq=1+[int]$view['progressSeq']
        }
        $view.partialText=$Text
        $view.partialMarkdown=$Markdown
        $view.charCount=$Text.Length
    } finally { [Threading.Monitor]::Exit($job.SyncRoot) }
}

function Set-BridgeStage($Job,[string]$Stage) {
    [Threading.Monitor]::Enter($Job.SyncRoot)
    try {
        $view=$Job.View
        if ([string]$view['stage'] -cne $Stage) { $view.progressSeq=1+[int]$view['progressSeq'] }
        $view.stage=$Stage
    } finally { [Threading.Monitor]::Exit($Job.SyncRoot) }
}

# 所要時間は、受付からの経過を区切りごとに控え、終わったときに差を取る。
function Set-BridgeMark($Job,[string]$Name) {
    if ($Job -and $Job['Timer']) { $Job["Mark$Name"]=[long]$Job.Timer.ElapsedMilliseconds }
}

function Get-BridgeTimings($Job) {
    $total=[long]$Job.Timer.ElapsedMilliseconds
    $start=[long]$Job['MarkStart']
    $ready=if ($Job.ContainsKey('MarkReady')) { [long]$Job.MarkReady } else { $total }
    $sent=if ($Job.ContainsKey('MarkSent')) { [long]$Job.MarkSent } else { $total }
    @{queueMs=$start;prepareMs=$ready-$start;inputMs=$sent-$ready;waitMs=$total-$sent;totalMs=$total}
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

# 本文から取り除いた終了の目印を、Markdown とコードブロックからも同じ規則で取り除く。
function Complete-BridgeRichReply($Reply,$Completion) {
    $markdown=[string](Get-BridgeField $Reply markdown '')
    $found=Get-BridgeField $Reply codeBlocks @()
    $blocks=@(foreach ($block in $found) {
        @{language=[string](Get-BridgeField $block language '');code=[string](Get-BridgeField $block code '')}
    })
    $found=Get-BridgeField $Reply citations @()
    $citations=@(foreach ($item in $found) {
        @{title=[string](Get-BridgeField $item title '');url=[string](Get-BridgeField $item url '')}
    })
    $marker=$Completion['endMarker']
    if ($marker) {
        $cut=Find-BridgeEndMarker $markdown $marker
        if ($cut -ge 0) {
            # 目印がコードブロックの最後の行にあるときは、囲みを閉じたままにする。
            $close=[regex]::Match($markdown.Substring($cut+$marker.Length),'(?m)^[ \t>]*`{3,}[ \t]*$')
            $markdown=(Complete-BridgeReply $markdown.Substring(0,$cut+$marker.Length) $Completion).text
            if ($close.Success) { $markdown+="`n"+$close.Value }
        }
        if ($blocks.Count -and (Find-BridgeEndMarker $blocks[-1].code $marker) -ge 0) {
            $blocks[-1].code=(Complete-BridgeReply $blocks[-1].code $Completion).text
        }
    }
    @{markdown=$markdown;codeBlocks=$blocks;citations=$citations}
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

# 文字は止まっていても、まだ途中に見える回答か。行の描画が遅れているコードブロックと、JSON がまだ読めない JSON の依頼が当たる。
function Test-BridgeReplyPending($Request,$Snapshot) {
    if ([int](Get-BridgeField $Snapshot pendingCode 0)) { return $true }
    $format=Get-BridgeField $Request responseFormat
    if (!(Test-BridgeJsonFormat $format)) { return $false }
    $rich=Complete-BridgeRichReply $Snapshot $Request.completion
    try { $null=Resolve-BridgeJsonReply $format $rich.codeBlocks $rich.markdown $Snapshot.text }
    catch { if ($_.Exception.Message -ceq 'invalid_json_output') { return $true }; throw }
    $false
}

$BridgeNoStartSec=25
$BridgeNoticeNoStartSec=3

function Wait-BridgeResponse($Request,$Before,$Model=$null) {
    $canFallback=$false
    if ($Model -and $Model -cne 'Auto' -and (Get-BridgeField $Request fallbackOnLimit $false) -and !(Get-BridgeField $Request agentUrl)) {
        # 候補には実名の代わりに sonnet などの別名も入る。
        $matched=$false
        foreach ($candidate in (Get-BridgeField $Request modelCandidates @())) {
            if ($matched -and $candidate -ceq 'Auto') { $canFallback=$true; break }
            if ((Resolve-BridgeModelName $candidate @($Model)) -ceq $Model) { $matched=$true }
        }
    }
    $beforeBannerError=Get-BridgeField $Before bannerError $false
    $silent=[Diagnostics.Stopwatch]::StartNew()
    $answerSeen=$false
    $started=$busySeen=$progressSeen=$false
    $lastShell=-1
    $previous=''
    $previousMarkdown=''
    $previousTool=''
    $previousActivity=''
    $activityChanged=[Diagnostics.Stopwatch]::StartNew()
    $changed=[Diagnostics.Stopwatch]::StartNew()
    $stable=[Diagnostics.Stopwatch]::StartNew()
    $reloaded=$false
    $limits=$Request.completion.timeouts
    $marker=$Request.completion.endMarker
    # 途中に見える回答を待ち足す上限。過ぎたら、そのまま受け取って後の検査に任せる。
    $settleMs=[Math]::Max([double]$limits.stableMs,[Math]::Min(4.0*$limits.stableMs,500.0*$limits.stallSec))
    $revealed=$false
    $snapshot=$null
    try {
        while ($true) {
            Assert-BridgeActive $context
            $snapshot=Read-BridgeResponseSnapshot
            if ($snapshot.limit -and $Model -cne 'Auto') { throw (New-BridgeLimitFailure $snapshot) }
            $text=$snapshot.text
            if ($snapshot.users -le $Before.users -and $text -ceq $Before.text) { $text='' }
            $markdown=if ($text) { [string](Get-BridgeField $snapshot markdown '') } else { '' }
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
            $activityMoved=$newTurn -and $activityHash -cne $previousActivity
            if ($activityMoved) {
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
                Publish-BridgeProgress $text $markdown
                $changed.Restart()
                $stable.Restart()
                $previous=$text
                $previousMarkdown=$markdown
            } elseif ($markdown -cne $previousMarkdown) {
                # 体裁だけの変化は伝えるが、本文が落ち着いたかどうかの判定には使わない。
                Publish-BridgeProgress $text $markdown
                $previousMarkdown=$markdown
            }
            if ($snapshot.security) { throw 'security_check' }
            if ($snapshot.blocked) { throw 'service_busy' }
            if ($snapshot.busy) { $busySeen=$true }
            if ($snapshot.progress) { $progressSeen=$true }
            # 本文・ツール出力は消えても再送しない。空の回答枠は通知に置き換わることがある。
            if ($text -or $toolText) { $started=$true }
            $answering=[int](Get-BridgeField $snapshot answerCount 0) -gt 0
            if ($answering) { $answerSeen=$true }
            $shellLen=[int](Get-BridgeField $snapshot shellLen 0)
            $moving=!$newTurn -or $snapshot.busy -or $snapshot.progress -or $activityMoved -or $shellLen -ne $lastShell
            if ($moving -or $answering -or $text -or $toolText) { $silent.Restart() }
            $lastShell=$shellLen
            $shellKind=[string](Get-BridgeField $snapshot shellKind 'none')
            $begun=$started -or ($answerSeen -and $shellKind -cnotin 'limit','error')
            if ($canFallback -and !$begun -and !$answering -and !$text -and !$toolText -and
                !$moving -and !$snapshot.refused -and !$snapshot.truncated) {
                $notice=$shellKind -cin 'limit','error' -or (!$beforeBannerError -and (Get-BridgeField $snapshot bannerError $false))
                $waitSec=if ($notice) { $BridgeNoticeNoStartSec } else { $BridgeNoStartSec }
                if ($silent.Elapsed.TotalSeconds -ge $waitSec) {
                    Assert-BridgeActive $context
                    $silentError=(New-BridgeFailure no_response no_response @{
                        shellKind=$shellKind;shellLen=$shellLen;silentMs=[int]$silent.ElapsedMilliseconds})
                    $silentError.Data['limitScope']=Get-BridgeField $snapshot limitScope 'transient'
                    throw $silentError
                }
            }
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
                if ($text -and (!$marker -or $markerMatched)) {
                    if ($stable.ElapsedMilliseconds -ge $settleMs -or !(Test-BridgeReplyPending $Request $snapshot)) { return $snapshot }
                    if (!$revealed -and [int](Get-BridgeField $snapshot pendingCode 0)) {
                        $revealed=$true
                        $null=Invoke-BridgePage 'return revealCode();'
                    }
                }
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
                $answerSeen=$false
                $reloaded=$true
                $activityChanged.Restart()
                $changed.Restart()
                $stable.Restart()
            }
            Start-Sleep -Milliseconds 120
        }
    } catch {
        $code=$_.Exception.Message
        if ($code -cnotin 'timeout','stall_timeout') { throw }
        $detail=@{reloaded=$reloaded;charCount=([string](Get-BridgeField $snapshot text '')).Length}
        foreach ($key in 'busy','progress','conversation','limit') {
            $detail[$key]=[bool](Get-BridgeField $snapshot $key $false)
        }
        foreach ($key in 'answerCount','articleCount','bannerCount') {
            $detail[$key]=Get-BridgeField $snapshot $key 0
        }
        if (Get-BridgeField $snapshot shellKind) {
            foreach ($key in 'shellKind','shellLen','bannerTextCount','bannerError') {
                $detail[$key]=Get-BridgeField $snapshot $key
            }
            $detail.busySeen=$busySeen
            $detail.progressSeen=$progressSeen
            $detail.silentMs=[int]$silent.ElapsedMilliseconds
        }
        throw (New-BridgeFailure $code $code $detail)
    }
}
