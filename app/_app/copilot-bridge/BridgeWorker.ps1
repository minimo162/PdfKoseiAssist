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
        if (!$Shared.Browser.Child) { Start-Warmup }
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
    try {
        Sync-BridgeModels
        $model=Get-BridgePreferredModel
        if ($model -cne 'Auto') { Select-BridgeModel $model }
    } catch { if ($_.Exception.Message -notin 'model_unavailable','model_limit') { throw } }
}

function Initialize-BridgeTab([switch]$Prepare) {
    Initialize-BridgeBrowser
    Open-NewChat
    if ($Prepare) { Initialize-BridgeModel }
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
    $hasNonAuto=@($r.modelCandidates | Where-Object { $_ -cne 'Auto' }).Count -gt 0
    $canUseAuto=$r['fallbackOnLimit'] -and $r.modelCandidates -ccontains 'Auto'
    $session.ImplicitModel=[bool]$r['implicitModel']
    $dir=Join-Path $Options.Temp $Job.View.jobId
    $view=$Job.View
    $reply=$null
    $delivered=[Collections.Generic.List[string]]::new()
    $status='failed'
    $lastUnavailable=$null
    $subreason=$null
    $diagnostic=$null
    try {
        Assert-BridgeActive $context
        if ($session['ResumePending'] -or ($Slot.Warm -and $Shared.Browser.Child.HasExited)) { $Slot.Warm=$false }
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
                }
            }
            $session.NeedsStop=$session.ResetInput=$false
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
        $view.stage='processing'
        $tried=@{}
        $sawLimit=$false
        if (!$session['Agent'] -and $hasNonAuto -and !$Shared.ModelsScanned) {
            try { Sync-BridgeModels }
            catch { if ($_.Exception.Message -ne 'model_unavailable' -or !$canUseAuto) { throw } }
        }
        foreach ($token in $r.modelCandidates) {
            Assert-BridgeActive $context
            $modelList=if ($session['Agent']) { $session['Models'] } else { $Shared['Models'] }
            $model=Resolve-BridgeModelName $token $modelList
            $session.ImplicitModel=[bool]$r['implicitModel'] -or
                ($model -ceq 'Auto' -and $tried.Count -gt 0 -and $r['fallbackOnLimit'])
            if ($tried.ContainsKey($model)) { continue }
            $tried[$model]=$true
            # 一覧にない Sonnet を画面で探し直さず、すぐ自動へ進む。
            if ($BridgeModelPolicy -cne 'app' -and $model -cne 'Auto' -and $model -cnotin $modelList) { continue }
            $view.modelUsed=$model
            if ($model -cne 'Auto' -and (Test-BridgeModelLimited $model)) {
                $sawLimit=$true
                if ($r['fallbackOnLimit']) { continue }
                throw 'model_limit'
            }
            try {
                $reply=Invoke-Job $r $model
                break
            } catch {
                $unselected=$model -cne 'Auto' -and $_.Exception.Message -eq 'input_failed' -and
                    $_.Exception.Data['BridgeSubreason'] -ceq 'model_not_selected'
                if (($_.Exception.Message -eq 'model_unavailable' -or $unselected) -and $r['fallbackOnLimit']) {
                    $lastUnavailable=$_.Exception
                    continue
                }
                if ($_.Exception.Message -ne 'model_limit') { throw }
                $sawLimit=$true
                if ($model -cne 'Auto') {
                    [Threading.Monitor]::Enter($Shared.Limits.SyncRoot)
                    try {
                        $Shared.Limits[$model]=[datetime]::UtcNow.AddMinutes(30).ToString('o')
                        Write-BridgeState $Shared.Cache (ConvertTo-Json -InputObject $Shared.Limits -Compress)
                    } finally { [Threading.Monitor]::Exit($Shared.Limits.SyncRoot) }
                }
                if (!$r['fallbackOnLimit']) { throw }
                Publish-BridgeProgress ''
            }
        }
        if (!$reply) {
            if ($sawLimit) { throw 'model_limit' }
            if ($lastUnavailable) { throw $lastUnavailable }
            throw 'model_unavailable'
        }
        $result=Complete-BridgeReply $reply.text $r.completion
        $files=@()
        if ($r.artifacts.enabled) {
            $view.stage='artifacts'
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
            'refused','truncated','profile_in_use','chat_not_ready','edge_missing') { $code='worker_error' }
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
            if ($Slot.Warm -and $code -in 'cancelled','stall_timeout','timeout') {
                $context.Clock.Last=[datetime]::UtcNow
                $context.Clock.End=$context.Clock.Last.AddSeconds(45)
                # Stop-Running can reopen a lost tab during interrupted snapshot recovery.
                if ($Job['SnapshotReconnectStreak']) { $session.NeedsStop=$true }
                else {
                    try { Stop-Running }
                    catch { $session.NeedsStop=$true }
                }
            }
            $Slot.Retain=$Job.SessionId -and $code -in 'cancelled','stall_timeout','timeout','model_limit','service_busy','security_check','input_failed','cdp_disconnected','artifact_missing','truncated'
            if ($Job.SessionId -and $view['stage'] -eq 'artifacts' -and $code -in 'invalid_artifact','worker_error' -and
                $session['PartialArtifacts'] -and $session.PartialArtifacts.Count) {
                $Slot.Retain=$true
            }
            if (!$Slot.Retain) { $Slot.Warm=$false }
            elseif ($Slot.Warm) { $session.ResetInput=$true }
            Remove-BridgeDirectory $dir
        }
        if (!$Job.SessionId) { $Slot.Warm=$false }
        $session.Remove('InitialUrl')
        $session.Remove('Agent')
        $final=$view.Clone()
        if ($status -eq 'succeeded') {
            $final.replyText=$result.text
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
        $final.elapsedMs=$Job.Timer.ElapsedMilliseconds
        $Job.Remove('LastPartial')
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
            Invoke-BridgeTurn $task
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
        if (!$Slot.Warm) { Close-BridgeTab }
        $Slot.Task=$null
    }
}
if ($session.Socket) { $session.Socket.Dispose() }
