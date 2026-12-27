param($Shared,$Options,$Slot)
$ErrorActionPreference='Stop'
. "$PSScriptRoot\BridgeCommon.ps1"
. "$PSScriptRoot\BridgeRequest.ps1"
. "$PSScriptRoot\BridgeArtifacts.ps1"
. "$PSScriptRoot\BridgeCompletion.ps1"
if ($Options.Transport -eq 'mock') { . "$PSScriptRoot\CopilotMockTransport.ps1" }
else { . "$PSScriptRoot\CopilotCdpWorker.ps1" }
$session=@{Browser=$Shared.Browser;Target=$null;Socket=$null;ConversationUrl=$null;Events=[Collections.Generic.List[object]]::new()
    Dom=(Read-BridgeText "$PSScriptRoot\BridgeDom.js");Turns=0;Origin=$null}
$context=@{Shared=$Shared;Job=$null;Clock=@{}}

function Initialize-BridgeBrowser {
    [Threading.Monitor]::Enter($Shared.Browser)
    try {
        if ($Shared.Browser.Child -and $Shared.Browser.Child.HasExited) { Dispose }
        if (!$Shared.Browser.Child) {
            # 終了が始まった後に、新しいブラウザーを起動しない。
            if ($Shared.Exit) { throw 'cancelled' }
            Start-Warmup
        }
    } finally { [Threading.Monitor]::Exit($Shared.Browser) }
}

function Invoke-BridgeSignin {
    $session=@{Browser=$Shared.Browser;Target=$null;Socket=$null;Dom=$session.Dom;Events=[Collections.Generic.List[object]]::new()}
    $context.Clock.End=$Shared.SigningIn.End
    try {
        Initialize-BridgeBrowser
        try {
            Show-BridgeWindow
            do {
                Assert-BridgeActive $context
                try {
                    $status=Get-BridgeSigninStatus
                    if ($status.ready -and !$status.signin) { break }
                } catch {
                    if ($_.Exception.Message -notin 'signin_required','cdp_error','untrusted_origin') { throw }
                }
                Start-Sleep -Milliseconds 200
            } while ($true)
            Assert-BridgeActive $context
        } finally {
            try { Hide-BridgeWindow } finally { Close-BridgeTab }
        }
        $Shared.State='ready'
        $Shared.SigningIn.Result='ready'
    } catch {
        $code=switch ($_.Exception.Message) {
            'timeout' { 'signin_timeout' }
            'untrusted_origin' { 'untrusted_origin' }
            default { 'signin_failed' }
        }
        $Shared.State=if ($code -eq 'untrusted_origin') { $code } else { 'signin_required' }
        $Shared.SigningIn.Result=$code
    }
}

# 投入してから一覧の取得と切り替えで待たせないよう、準備の間に済ませる。選べなくても準備は成功とする。
function Initialize-BridgeModel {
    if ($BridgeModelPolicy -cne 'all') { return }
    $model='Auto'
    try {
        Sync-BridgeModels
        $model=Get-BridgePreferredModel
        if ($model -cne 'Auto') { Select-BridgeModel $model }
    } catch {
        if ($_.Exception.Message -eq 'model_limit' -and $model -cne 'Auto') {
            Set-BridgeModelLimited $model -LimitScope $_.Exception.Data['limitScope']
            try { Select-BridgeModel Auto }
            catch { if ($_.Exception.Message -notin 'model_unavailable','model_limit') { throw } }
        } elseif ($_.Exception.Message -notin 'model_unavailable','model_limit') { throw }
    }
}

function Initialize-BridgeTab([switch]$Prepare) {
    Initialize-BridgeBrowser
    Open-NewChat
    if ($Prepare) { Initialize-BridgeModel }
    $session.NeedsStop=$session.ResetInput=$false
    $session.TabTurns=0
    $Slot.Warm=$true
    $Shared.State='ready'
}

# セッションのない依頼が成功した後、同じタブを次の依頼のために新しいチャットへ戻す。
function Restore-BridgeTab {
    if ($Shared.Exit) { return }
    if (!(Reset-BridgeChatTab)) { $session.TabTurns=0 }
    try { Initialize-BridgeModel }
    catch {
        if ($Shared.Exit -or !$session.TabTurns) { throw }
        # モデルの選び直しで止まった画面は残さず、作り直す。
        Initialize-BridgeTab -Prepare
        return
    }
    $session.NeedsStop=$session.ResetInput=$false
    $Slot.Warm=$true
    $Shared.State='ready'
}

function Sync-BridgeModels {
    [Threading.Monitor]::Enter($Shared.ModelScanLock)
    try {
        if ($Shared.ModelsScanned) { return }
        # 一覧のない画面で、ジョブのたびに待たない。
        if ($Shared['ModelScanRetryUtc'] -and $Shared.ModelScanRetryUtc -gt [datetime]::UtcNow) { throw 'model_unavailable' }
        try { Select-BridgeModel Auto -Discover -ForceScan }
        catch {
            if ($_.Exception.Message -ne 'model_unavailable') { throw }
            if (!$Shared.ModelsScanned) {
                $Shared.ModelScanRetryUtc=[datetime]::UtcNow.AddMinutes(10)
                throw
            }
        }
    } finally { [Threading.Monitor]::Exit($Shared.ModelScanLock) }
}

function Invoke-BridgeTurn($Job) {
    $r=$Job.Request
    $hadHistory=[bool]($Job.Chat -and ($Job.Chat.ResumeUrl -or $Job.Chat.ConversationUrl))
    $explicitAuto=$false
    $autoOnly=$false
    $hasNonAuto=@($r.modelCandidates | Where-Object { $_ -cne 'Auto' }).Count -gt 0
    $canUseAuto=$r['fallbackOnLimit'] -and $r.modelCandidates -ccontains 'Auto'
    $session.ImplicitModel=[bool]$r['implicitModel']
    $dir=Join-Path $Options.Temp $Job.View.jobId
    $view=$Job.View
    $view.modelRoute='direct'
    $view.limitFallback=$false
    $view.cooldownSkipped=$false
    $reply=$null
    $delivered=[Collections.Generic.List[string]]::new()
    $status='failed'
    $lastUnavailable=$null
    $subreason=$null
    $diagnostic=$null
    $reused=$false
    $tab=$null
    try {
        Assert-BridgeActive $context
        if ($session['ResumePending'] -or ($Slot.Warm -and $Shared.Browser.Child.HasExited)) { $Slot.Warm=$false }
        $reused=$Slot.Warm -and !$r['agentUrl'] -and [int]$session['TabTurns'] -gt 0
        if ($r['agentUrl']) {
            $Slot.Warm=$false
            Initialize-BridgeBrowser
            $session.InitialUrl=$r.agentUrl
            $session.Agent=$true
            $session.Models=@()
            $session.ModelsScanned=$false
            Open-AgentChat $session.InitialUrl -SkipAuto:$hasNonAuto
            if ($hasNonAuto -and !$session.ModelsScanned) {
                try { Select-BridgeModel Auto -Discover -ForceScan }
                catch {
                    if ($_.Exception.Message -ne 'model_unavailable' -or !$canUseAuto) { throw }
                    $view.modelRoute='scan_failed'
                }
            }
            $session.NeedsStop=$session.ResetInput=$false
            $session.TabTurns=0
            $Shared.State='ready'
        } elseif (!$Slot.Warm) {
            Initialize-BridgeTab
            if ($Job.Chat -and !$Job.Chat.ResumeUrl) {
                if ($session['ResumePending']) { Resume-BridgeConversation $session.ResumePending }
                elseif ($Job.Chat.ConversationUrl) { Resume-BridgeConversation $Job.Chat.ConversationUrl }
            }
        }
        if ($Job.Chat -and $Job.Chat.ResumeUrl) {
            Resume-BridgeConversation $Job.Chat.ResumeUrl
            $Job.Chat.ResumeUrl=$null
        }
        if ($session['NeedsStop']) {
            Stop-Running
            $session.NeedsStop=$false
        }
        $tab=$session['Target']
        $view.tabReused=$reused
        Set-BridgeMark $Job Ready
        Set-BridgeStage $Job processing
        $tried=@{}
        $sawLimit=$false
        if (!$session['Agent'] -and $hasNonAuto -and !$Shared.ModelsScanned) {
            try { Sync-BridgeModels }
            catch {
                if ($_.Exception.Message -ne 'model_unavailable' -or !$canUseAuto) { throw }
                $view.modelRoute='scan_failed'
            }
        }
        foreach ($token in $r.modelCandidates) {
            Assert-BridgeActive $context
            $modelList=if ($session['Agent']) { $session['Models'] } else { $Shared['Models'] }
            $model=Resolve-BridgeModelName $token $modelList
            $session.ImplicitModel=[bool]$r['implicitModel'] -or
                ($model -ceq 'Auto' -and $tried.Count -gt 0 -and $r['fallbackOnLimit'])
            if (($explicitAuto -or $BridgeModelPolicy -ceq 'auto') -and $model -ceq 'Auto') { $session.ImplicitModel=$false }
            if ($tried.ContainsKey($model) -or ($autoOnly -and $model -cne 'Auto')) { continue }
            $tried[$model]=$true
            # 一覧にない Sonnet を画面で探し直さず、すぐ自動へ進む。
            if ($BridgeModelPolicy -cne 'app' -and $model -cne 'Auto' -and $model -cnotin $modelList) {
                if ($view.modelRoute -cne 'scan_failed') { $view.modelRoute='not_listed' }
                continue
            }
            $view.modelUsed=$model
            if ($model -cne 'Auto' -and (Test-BridgeModelLimited $model)) {
                $sawLimit=$true
                if ($r['fallbackOnLimit']) {
                    $view.cooldownSkipped=$true
                    $view.modelRoute='cooldown'
                    continue
                }
                throw 'model_limit'
            }
            try {
                $session.AttemptSent=$false
                $reply=Invoke-Job $r $model
                Write-BridgeUsage $r['requestedModel'] $model ok
                break
            } catch {
                $scope=$_.Exception.Data['limitScope']
                $failure=$_.Exception.Message
                $isLimit=$failure -ceq 'model_limit' -or ($failure -ceq 'no_response' -and $_.Exception.Data['BridgeDetail'].shellKind -ceq 'limit')
                if ($isLimit -or $session.AttemptSent) {
                    $result=if ($isLimit -and $scope -ceq 'weekly') { 'weekly_limit' }
                        elseif ($isLimit) { 'model_limit' }
                        elseif ($failure -cin 'timeout','stall_timeout','no_response','cancelled') { $failure }
                        else { 'error' }
                    Write-BridgeUsage $r['requestedModel'] $model $result
                }
                if ($_.Exception.Message -ceq 'no_response' -and $model -cne 'Auto' -and $canUseAuto -and !$r['agentUrl']) {
                    $detail=$_.Exception.Data['BridgeDetail']
                    Assert-BridgeActive $context
                    $autoOnly=$true
                    $limited=$detail.shellKind -ceq 'limit'
                    if ($limited) {
                        $view.modelRoute='limit'
                        $view.limitFallback=$true
                        $sawLimit=$true
                    } else { $view.modelRoute='no_response' }
                    $view.fallbackShellKind=$detail.shellKind
                    $view.fallbackShellLen=$detail.shellLen
                    $view.fallbackSilentMs=$detail.silentMs
                    $minutes=if ($limited) { 30 } else { 10 }
                    Set-BridgeModelLimited $model -Minutes $minutes -LimitScope $scope
                    $explicitAuto=$true
                    $session.ImplicitModel=$false
                    Stop-Running
                    Assert-BridgeActive $context
                    if (!$hadHistory) {
                        if ($Job.Chat) { $Job.Chat.ConversationUrl=$null }
                        $view.conversationUrl=$null
                        try {
                            # false なら Reset 内ですでに新しいタブを開いている。
                            if (!(Reset-BridgeChatTab)) { $session.TabTurns=0 }
                        } catch {
                            if ($_.Exception.Message -in 'cancelled','timeout') { throw }
                            Assert-BridgeActive $context
                            Restore-BridgeTab
                        }
                    }
                    # 継続会話では Invoke-Job が Auto の選択前に古い通知を整理する。
                    Publish-BridgeProgress ''
                    continue
                }
                $unselected=$model -cne 'Auto' -and $_.Exception.Message -eq 'input_failed' -and
                    $_.Exception.Data['BridgeSubreason'] -ceq 'model_not_selected'
                if (($_.Exception.Message -eq 'model_unavailable' -or $unselected) -and $r['fallbackOnLimit']) {
                    if ($model -cne 'Auto') {
                        $view.modelRoute=if ($unselected) { 'unselected' }
                            elseif ($_.Exception.Data['BridgeSubreason'] -ceq 'model_not_in_menu') { 'not_listed' }
                            else { 'disabled' }
                    }
                    $lastUnavailable=$_.Exception
                    continue
                }
                if ($_.Exception.Message -ne 'model_limit') { throw }
                $sawLimit=$true
                Set-BridgeModelLimited $model -LimitScope $_.Exception.Data['limitScope']
                if (!$r['fallbackOnLimit']) { throw }
                if ($model -cne 'Auto') {
                    $view.limitFallback=$true
                    $view.modelRoute='limit'
                    if ($Job.ContainsKey('MarkSent')) { $explicitAuto=$true }
                }
                Publish-BridgeProgress ''
            }
        }
        if (!$reply) {
            if ($sawLimit) { throw 'model_limit' }
            if ($lastUnavailable) { throw $lastUnavailable }
            throw 'model_unavailable'
        }
        $result=Complete-BridgeReply $reply.text $r.completion
        $rich=Complete-BridgeRichReply $reply $r.completion
        $json=$null
        if (Test-BridgeJsonFormat $r['responseFormat']) {
            $json=Resolve-BridgeJsonReply $r.responseFormat $rich.codeBlocks $rich.markdown $result.text ([int](Get-BridgeField $reply pendingCode 0))
        }
        $files=@()
        if ($r.artifacts.enabled) {
            Set-BridgeStage $Job artifacts
            [void][IO.Directory]::CreateDirectory($dir)
            $received=Receive-BridgeArtifacts $reply $dir $r.artifacts $session $delivered
            $files=$received.files
            if ($files.Count -and $r.artifacts['saveDir']) {
                Copy-BridgeArtifacts $files $r.artifacts.saveDir
            }
        }
        Assert-BridgeActive $context
        $status='succeeded'
    } catch {
        $code=$_.Exception.Message
        $subreason=$_.Exception.Data['BridgeSubreason']
        $diagnostic=$_.Exception.Data['BridgeDetail']
        if ($code -in 'signin_required','untrusted_origin') { $Shared.State=$code }
        if ($code -notin 'signin_required','untrusted_origin','model_limit','model_unavailable','timeout','stall_timeout','cancelled',
            'input_failed','send_failed','upload_failed','artifact_missing','invalid_artifact','service_busy','security_check','cdp_error','cdp_disconnected',
            'refused','truncated','profile_in_use','chat_not_ready','edge_missing','invalid_json_output') {
            $code='worker_error'
            $subreason='unexpected_exception'
            $diagnostic=Get-BridgeExceptionDetail $_
        }
    } finally {
        $session.Remove('Models')
        $session.Remove('ModelsScanned')
        $session.Remove('ImplicitModel')
        [Threading.Monitor]::Enter($Job.SyncRoot)
        try {
            $Job.Finishing=$true
            if ($Job.Cancel -or $Shared.Exit) { $code='cancelled';$status='cancelled' }
        } finally { [Threading.Monitor]::Exit($Job.SyncRoot) }
        if ($status -ne 'succeeded') {
            if ($session['ResumePending']) { $Slot.Warm=$false }
            # ホストの終了中は、直後にブラウザーごと閉じる。画面の操作で、正常に閉じるための時間を使わない。
            if ($Slot.Warm -and !$Shared.Exit -and $code -in 'cancelled','stall_timeout','timeout') {
                $context.Clock.Last=[datetime]::UtcNow
                $context.Clock.End=$context.Clock.Last.AddSeconds(45)
                # Stop-Running can reopen a lost tab during interrupted snapshot recovery.
                if ($Job['SnapshotReconnectStreak']) { $session.NeedsStop=$true }
                else {
                    try { Stop-Running }
                    catch { $session.NeedsStop=$true }
                }
            }
            $Slot.Retain=$Job.SessionId -and $code -in 'cancelled','stall_timeout','timeout','model_limit','service_busy','security_check','input_failed','cdp_disconnected','artifact_missing','truncated','invalid_json_output'
            if ($Job.SessionId -and $view['stage'] -eq 'artifacts' -and $code -in 'invalid_artifact','worker_error' -and
                $session['PartialArtifacts'] -and $session.PartialArtifacts.Count) {
                $Slot.Retain=$true
            }
            if (!$Slot.Retain) { $Slot.Warm=$false }
            elseif ($Slot.Warm) { $session.ResetInput=$true }
            Remove-BridgeDirectory $dir
        }
        $session.TabTurns=1+[int]$session['TabTurns']
        if (!$Job.SessionId) {
            # 画面を戻すのは結果を渡した後。ここでは、戻してよいタブかどうかだけを残す。
            $session.Recycle=$status -eq 'succeeded' -and $Slot.Warm -and !$session['Agent']
            $Slot.Warm=$false
            # 続けて来た依頼が、新しいタブを開かずにこのタブを待てるようにする。
            if ($session.Recycle) { $Slot.Recycling=[datetime]::UtcNow }
        }
        $session.Remove('InitialUrl')
        $session.Remove('Agent')
        $final=$view.Clone()
        if ($status -eq 'succeeded') {
            $final.replyText=$result.text
            $final.replyMarkdown=$rich.markdown
            $final.codeBlocks=@($rich.codeBlocks)
            $final.citations=@($rich.citations)
            if ($json) {
                $final.replyJson=$json.json
                $final.parsedJson=$json.value
            }
            if ($Job.Chat) { $Job.Chat.Turns=1+[int]$Job.Chat['Turns'] }
            $final.completionInfo=$result.info
            $final.artifacts=$files
            if ($r.artifacts.enabled) {
                $final.missingArtifacts=$received.missing
                foreach ($name in $delivered) { $session.PartialArtifacts.Remove($name) }
                $final.partialArtifacts=@(Get-BridgePartialArtifacts $session.PartialArtifacts $r.artifacts.gzb64Prefixes)
            }
        } else {
            if (!$final['partialText'] -and $Job['LastPartial']) {
                $final.partialText=$Job.LastPartial
                $final.partialMarkdown=[string]$Job['LastPartialMarkdown']
                $final.charCount=$Job.LastPartial.Length
            }
            $final.error=@{code=$code;message=(Get-BridgeMessage $code)}
            if (Test-BridgeSubreason $code $subreason) {
                $final.error.detail=@{subreason=$subreason}
                $final.error.detail+=ConvertTo-BridgeFailureDetail $subreason $diagnostic
            }
            $final.completionInfo=@{endMarkerMatched=$false;refused=($code -eq 'refused')
                truncated=($code -in 'truncated','stall_timeout','timeout');finishReason=$code}
        }
        $final.status=$status
        $final.stage=$status
        $final.progressSeq=1+[int]$view['progressSeq']
        $final.tabReused=$reused -and $session['Target'] -ceq $tab
        $final.timingsMs=Get-BridgeTimings $Job
        $final.elapsedMs=$Job.Timer.ElapsedMilliseconds
        $Job.Remove('LastPartial')
        $Job.Remove('LastPartialMarkdown')
        $Job.Chat=$null
        $Job.Request=$null
        $Job.FinishedUtc=[datetime]::UtcNow
        $Job.View=$final
    }
}

while (!$Shared.Exit) {
    if ($Slot.Release -and !$Slot.Task) {
        Close-BridgeTab
        $Slot.Warm=$false
        $session.Remove('FailedLinks')
        $session.Remove('PartialArtifacts')
        $session.Remove('ResumePending')
        $Slot.Owner=$null
        $Slot.Release=$false
    }
    $task=$Slot.Task
    if (!$task) { Start-Sleep -Milliseconds 15; continue }
    $Slot.Retain=$false
    $now=[datetime]::UtcNow
    $context.Clock.Last=$now
    $context.Clock.End=$now.AddSeconds(90)
    try {
        if ($task -eq 'signin') {
            Invoke-BridgeSignin
        } elseif ($task -eq 'warm') {
            Initialize-BridgeTab -Prepare
        } else {
            $context.Job=$task
            $context.Clock.End=$now.AddSeconds($task.Request.completion.timeouts.totalSec)
            $session.Remove('Recycle')
            Invoke-BridgeTurn $task
            if ($session['Recycle'] -and !$Shared.Exit) {
                # 結果はもう渡してあるので、受付からは準備中のタブとして見せる。
                $context.Job=$null
                $Slot.Task='warm'
                $context.Clock.Last=[datetime]::UtcNow
                $context.Clock.End=$context.Clock.Last.AddSeconds(90)
                Restore-BridgeTab
            }
        }
    } catch {
        $Shared.State=if ($_.Exception.Message -in 'signin_required','untrusted_origin') { $_.Exception.Message } else { 'error' }
        $Slot.Warm=$false
    } finally {
        $context.Job=$null
        if (!$Slot.Owner) {
            $session.Remove('FailedLinks')
            $session.Remove('PartialArtifacts')
            $session.Remove('ResumePending')
        }
        if (!$Slot.Warm -and !$Shared.Exit) { Close-BridgeTab }
        $Slot.Used=$Slot.Warm -and [int]$session['TabTurns'] -gt 0
        $Slot.Recycling=$null
        $Slot.Task=$null
    }
}
if ($session.Socket) { $session.Socket.Dispose() }
