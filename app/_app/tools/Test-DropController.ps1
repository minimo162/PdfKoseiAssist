$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'src/Paths.ps1');Set-KoseiRoot $root
. (Join-Path $root 'src/DropFiles.ps1')
. (Join-Path $root 'src/DropReview.ps1')
. (Join-Path $root 'src/DesktopUi.ps1')
# issue #182: トレイの短い文は status().progress から作り、63文字のツールチップに収める。
function New-Progress([string]$Phase,[string]$Label='',[int]$Done=0,[int]$Total=0,[string]$Remaining=''){
    [pscustomobject]@{phase=$Phase;stage_label=$Label;stage_index=3;stage_total=3;done=$Done;total=$Total;remaining_ms=$null;remaining_label=$Remaining}
}
$statusCases=@(
    @{Progress=(New-Progress 'running' '原稿との突き合わせ' 8 12 '約1分');Want='原稿との突き合わせ 8/12・残り約1分'},
    @{Progress=(New-Progress 'running' '原稿との突き合わせ' 1 12 '');Want='原稿との突き合わせ 1/12'},
    @{Progress=(New-Progress 'running' '文書全体の整合性' 5 9 '1分未満');Want='文書全体の整合性 5/9・残り1分未満'},
    @{Progress=(New-Progress 'running' '' 0 0 '');Want='校正中'},
    @{Progress=(New-Progress 'preparing' 'Copilot準備中…');Want='準備中'},
    @{Progress=(New-Progress 'idle');Want='準備中'},
    @{Progress=$null;Want='準備中'},
    @{Progress=(New-Progress 'needs_user_visibility');Want='Copilot画面の確認待ち'},
    @{Progress=(New-Progress 'importing' '原稿との突き合わせ' 12 12);Want='結果を取り込んでいます'},
    @{Progress=(New-Progress 'done' '' 12 12);Want='結果をまとめています'}
)
foreach($case in $statusCases){
    $got=ConvertTo-KoseiDropStatusText $case.Progress
    if($got -ne $case.Want){throw ('Drop status text: want '+$case.Want+' got '+$got)}
    $tray=ConvertTo-KoseiTrayText $got
    if($tray.Length -gt 63 -or $tray.EndsWith('…')){throw ('Drop status does not fit tooltip: '+$tray)}
}
$long=ConvertTo-KoseiDropStatusText (New-Progress 'running' ('とても長い段階名'*20) 123 456 '約2時間30分')
$longTray=ConvertTo-KoseiTrayText $long
if($longTray.Length -gt 63 -or $longTray.EndsWith('…') -or !$long.EndsWith(' 123/456・残り約2時間30分')){throw ('Long stage label must be shortened before the counts: '+$longTray)}
foreach($fixed in @('準備中','Copilotの準備を待っています','サインイン待ち（開いた Edge でサインインしてください）','レポートを作成しています','中止しています')){
    if((ConvertTo-KoseiTrayText $fixed).EndsWith('…')){throw ('Fixed status truncated: '+$fixed)}
}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$temp=Join-Path ([IO.Path]::GetTempPath()) ('kosei-controller-'+[guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($temp)
$previous=$env:PDF_KOSEI_DATA_DIR;$env:PDF_KOSEI_DATA_DIR=$temp
$paths=@((Join-Path $temp '原稿_ja.pdf'),(Join-Path $temp '対象_en.pdf'))
foreach($path in $paths){[IO.File]::WriteAllText($path,'test')}
$script:calls=New-Object 'System.Collections.Generic.List[string]'
$script:retained=0;$script:shutdownAccepted=0;$script:shutdownRejected=0;$script:shutdownError=''
$script:detected='その他'
$script:showCopilotCount=0;$script:pollPlan=$null;$script:cdpFailInFinally=$false;$script:httpCancelCalled=0;$script:httpAckCalled=0
$script:processDisposed=0;$script:stoppedPids=New-Object 'System.Collections.Generic.List[int]'
function Get-KoseiSettings { return [pscustomobject]@{server_ports=@(60001);cdp_port=60002;drop_open_report=$false} }
function Get-KoseiAppVersion { return '95.5' }
function Write-KoseiLog { param($Message,$Level) }
function Stop-Process { param([int]$Id,[string]$ErrorAction) $script:stoppedPids.Add($Id);$script:calls.Add('Stop-Process:'+$Id) }
function Invoke-RestMethod {
    param($Uri,$Method,$TimeoutSec,$Body,$Headers,$ContentType,[switch]$UseBasicParsing)
    $script:calls.Add([string]$Uri)
    if($Uri -like '*/api/show-copilot' -and $Method -eq 'POST'){$script:showCopilotCount++;if($script:signinPlan -eq 'recover'){$script:signinPolls=3};return @{ok=$true}}
    if($Uri -like '*/__health'){if($script:noServer -and !$script:serverLaunched){throw 'offline'};return @{ok=$true;version=$script:serverVersion}}
    if($Uri -like '*/__shutdown'){
        if($script:shutdownError){throw $script:shutdownError}
        # 実物と同じく、再接続用の結果を保持している間は終了を断る。
        if($script:retained -gt 0){$script:shutdownRejected++;throw 'The remote server returned an error: (409) Conflict.'}
        $script:shutdownBody=$Body;$script:shutdownAccepted++;return @{ok=$true}
    }
    if($Uri -like '*/api/review/cancel'){$script:httpCancelCalled++;return @{ok=$true}}
    if($Uri -like '*/api/review/jobs/*/ack'){$script:httpAckCalled++;$parsed=$Body|ConvertFrom-Json;return @{ok=$true;acknowledged=$true;job_id='0123456789abcdef0123456789abcdef';chain_id=[string]$parsed.chain_id}}
    if($Uri -like '*/api/review/recoverable/ack'){$script:retained--;return @{ok=$true;acknowledged=$true}}
    if($Uri -like '*/api/review/recoverable'){return @{recoverable=($script:retained -gt 0)}}
    if($Uri -like '*/api/ready-state'){if($script:signinPlan){if($script:signinPolls -gt 0){$script:signinPolls--;if(!$script:signinPolls){$script:signinPlan=''}};$script:statusDuringSignin=$script:shared.Status;return @{state='signin_required';job_running=$false}};if($script:transientSignin){$script:transientSignin=$false;return @{state='signin_required';job_running=$false}};return @{state='ready';job_running=$script:busy}}
    if($Uri -like '*/json/version'){return @{webSocketDebuggerUrl='ws://browser'}}
    if($Uri -like '*/api/review/jobs/*'){
        $script:checkpointPoll++
        if($script:httpCancelCalled -eq 0 -and $script:cdpFailInFinally){
            return @{mode='running';id='0123456789abcdef0123456789abcdef';result_retained=$false;recovery_checkpoint_ready=$false;recovery_chain_id='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}
        }
        return @{mode='cancelled';id='0123456789abcdef0123456789abcdef';result_retained=$true;recovery_checkpoint_ready=($script:checkpointPoll -gt 1);recovery_chain_id=$(if($script:cdpFailInFinally){'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'}else{''})}
    }
    throw ('Unexpected request: '+$Uri)
}
function Get-KoseiCdpTargets { param($Port) return @{id='target';webSocketDebuggerUrl='ws://page'} }
$script:edgeRunning=$true;$script:edgeStarts=0
function Test-KoseiDevTools { param($Port) return $script:edgeRunning }
function Start-KoseiCopilotEdge { param($Settings) $script:edgeStarts++;if($script:edgeStartError){throw $script:edgeStartError};$script:edgeRunning=$true }
$script:edgeStops=New-Object 'System.Collections.Generic.List[string]'
function Close-KoseiDropEdge { param($Settings,[switch]$OnlyIfBlank,$ClosedTargetId) $script:calls.Add('Close-KoseiDropEdge');$script:edgeStops.Add([string][bool]$OnlyIfBlank+':'+$ClosedTargetId);return 'edge-process' }
function Wait-KoseiDropEdgeExit { param($Process) if(($Process -join ',') -ne 'edge-process'){throw 'Unexpected Edge process'};$script:edgeWaits++;return $true }
$script:edgeWaits=0
function Invoke-KoseiCdpMethod {
    param($WebSocketUrl,$Method,$Params,$TimeoutSeconds)
    $script:calls.Add($Method)
    if($Method -eq 'Target.createTarget'){return @{result=@{targetId='target'}}}
    return @{result=@{windowId=1}}
}
function Invoke-KoseiCdpEval {
    param($WebSocketUrl,$Expression,$TimeoutSeconds)
    $script:calls.Add($Expression)
    if($Expression -eq 'window.__koseiAutomation && window.__koseiAutomation.version'){return '95.5'}
    if($Expression -eq 'document.visibilityState'){return 'visible'}
    if($Expression -like '*detectLanguage*'){return @{language=$script:detected}}
    if($Expression -like '*startFull*' -or $Expression -like '*startDocumentCheck*'){$script:started=$true;return $true}
    if($Expression -eq 'window.__koseiAutomation.status()'){
        if($script:cdpFailInFinally -and $script:shared.CancelRequested){throw 'WebSocket closed'}
        $script:poll++
        if($script:pollPlan){
            $idx=[Math]::Min($script:poll-1,$script:pollPlan.Count-1)
            $entry=$script:pollPlan[$idx]
            if($entry.OnPoll){& $entry.OnPoll}
            return $entry.Status
        }
        if($script:poll -eq 2){$script:statusAfterPoll=$script:shared.Status}
        if($script:cancelRun){$script:shared.CancelRequested=$true}
        $progress=[pscustomobject]@{phase='running';stage_label='原稿との突き合わせ';stage_index=3;stage_total=3;done=8;total=12;remaining_ms=60000;remaining_label='約1分'}
        return @{running=($script:poll -eq 1);job_id='0123456789abcdef0123456789abcdef';card='原稿との突き合わせ（3/3） — 完了 8/12・残り 4 中止現在の段階:';detail='依頼別の詳細';last_error='';progress=$progress}
    }
    if($Expression -like '*acknowledgeCancelled*'){
        if($script:cdpFailInFinally){throw 'WebSocket closed'}
        if($script:checkpointPoll -lt 2){throw 'Acknowledged before durable checkpoint'}
        return @{job_id='0123456789abcdef0123456789abcdef';chain_id=''}
    }
    if($Expression -like '*packets()*'){return @(@{status='done'})}
    if($Expression -like '*exportReportZip*'){
        $zip=[IO.Compression.ZipFile]::Open((Join-Path $script:shared.Session 'report.zip'),[IO.Compression.ZipArchiveMode]::Create)
        try{$entry=$zip.CreateEntry('_data/指摘.json');$writer=[IO.StreamWriter]::new($entry.Open());try{$writer.Write('{"findings":[]}')}finally{$writer.Dispose()}}finally{$zip.Dispose()}
        return @{ok=$true;findings=0;excluded=0}
    }
    return $true
}
function Start-Process {
    param($FilePath,$ArgumentList,$WindowStyle,[switch]$PassThru)
    $script:calls.Add('open:'+([string]$FilePath))
    if($PassThru){
        $script:serverLaunched=$true
        $path=Get-KoseiLocalAppUrlPath
        [IO.File]::WriteAllText($path,'http://127.0.0.1:60001/')
        (Get-Item -LiteralPath $path).LastWriteTime=(Get-Date).AddSeconds(1)
        $proc=[pscustomobject]@{HasExited=$false;Id=43210}
        $script:waitMs=0
        $proc|Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) $script:waitMs+=$ms; return $true }
        $proc|Add-Member -MemberType ScriptMethod -Name Dispose -Value { $script:processDisposed++ }
        return $proc
    }
    return $null
}
function New-Shared { return [hashtable]::Synchronized(@{NoTray=$true;CancelRequested=$false;ShowCopilot=$false;Finished=$false;ExitCode=1;Error=''}) }
try {
    $script:serverVersion='old';$script:busy=$false;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared
    if($script:shared.ExitCode -ne 1 -or $script:shared.Error -notmatch '別の版'){throw 'Version mismatch was not rejected'}
    if($script:calls -contains 'Target.createTarget'){throw 'Browser opened against wrong version'}
    $script:serverVersion='95.5';$script:busy=$true;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared
    if($script:shared.Error -notmatch '別の校正'){throw 'Busy server was not rejected'}
    $script:transientSignin=$true;$script:busy=$false;$script:poll=0;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared
    if($script:shared.ExitCode -ne 0){throw ('Controller did not complete: '+$script:shared.Error)}
    if($script:statusAfterPoll -ne '原稿との突き合わせ 8/12・残り約1分'){throw ('Tray status was not built from status().progress: '+$script:statusAfterPoll)}
    if($script:shared.Status -ne 'レポートを作成しています'){throw ('Report phase status missing: '+$script:shared.Status)}
    if(Test-Path -LiteralPath $script:shared.Session){throw 'Successful session was not cleaned'}
    if(!(Test-Path -LiteralPath (Join-Path $script:shared.Result '_data/指摘.json'))){throw 'Result not saved'}
    if(@($script:calls|Where-Object{$_ -like '*/__shutdown'}).Count){throw 'Shared server was stopped'}
    if($script:calls -notcontains 'Target.closeTarget'){throw 'Owned app target was not closed'}
    $load=@($script:calls|Where-Object{$_ -like '*loadTarget*'})[0]
    if($load -notlike '*input/2*'){throw 'Reversed Japanese/English assignment failed'}
    $previousMode=$env:PDF_KOSEI_VERIFY_MODE
    try{
        $env:PDF_KOSEI_VERIFY_MODE='live'
        $script:poll=0;$script:calls.Clear();$script:shared=New-Shared
        Invoke-KoseiDropReview $paths $script:shared
        if($script:shared.ExitCode -ne 0){throw ('Paired verification failed: '+$script:shared.Error)}
        if($script:calls -notcontains 'window.__koseiAutomation.startConsistency({sectionWidth:1, overlap:0, combined:true, noRef:false, profile:"consistency1"})'){throw 'Paired verification must explicitly enable the reference'}
    }finally{$env:PDF_KOSEI_VERIFY_MODE=$previousMode}
    # 日本語のPDFだけなら、英文として校正せず、文書全体の点検（日本語の整合性チェック）を始める。
    $script:detected='日本語';$script:poll=0;$script:calls.Clear();$script:shared=New-Shared
    Invoke-KoseiDropReview @($paths[0]) $script:shared
    $script:detected='その他'
    if($script:shared.ExitCode -ne 0){throw ('Japanese-only run failed: '+$script:shared.Error)}
    if(!@($script:calls|Where-Object{$_ -like '*startDocumentCheck*'}).Count -or @($script:calls|Where-Object{$_ -like '*startFull*'}).Count){throw 'Japanese-only send did not start the document check'}
    if($script:shared.Notification -ne '校正を始めました：原稿_ja.pdf（日本語の整合性チェック）'){throw ('Japanese-only notification: '+$script:shared.Notification)}
    if($script:shared.CompletionTitle -ne '「原稿_ja.pdf」の整合性チェックが終わりました'){throw ('Japanese-only completion: '+$script:shared.CompletionTitle)}
    if($script:shared.StatusHeading -ne '日本語PDFの整合性を確認しています'){throw ('Japanese-only status heading: '+$script:shared.StatusHeading)}
    # 使い回したアプリはあるが Copilot 用の Edge が閉じられているとき、Edge を起動してからつなぐ（実機 2026-10-23）。
    $script:edgeRunning=$false;$script:edgeStarts=0;$script:poll=0;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    if($script:shared.ExitCode -ne 0 -or $script:edgeStarts -ne 1){throw ('Closed Copilot Edge was not restarted: starts='+$script:edgeStarts+' error='+$script:shared.Error)}
    if($script:shared.StatusHeading -ne '英文PDFを校正しています'){throw ('English status heading: '+$script:shared.StatusHeading)}
    $script:poll=0;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    if($script:edgeStarts -ne 1){throw 'Edge was started although it was already running'}
    # 自分で起動した Edge は、成功・失敗のどちらでもタブを閉じたあとに終了する。使い回した Edge は、空の窓しか無いときだけ閉じる。
    if($script:edgeStops[$script:edgeStops.Count-2] -ne 'False:target'){throw ('Started Edge was not closed: '+($script:edgeStops -join ','))}
    if($script:edgeStops[$script:edgeStops.Count-1] -ne 'True:target'){throw ('Reused Edge must be closed only when blank: '+($script:edgeStops -join ','))}
    if($script:calls.LastIndexOf('Target.closeTarget') -gt $script:calls.LastIndexOf('Close-KoseiDropEdge')){throw 'Edge was closed before the review tab'}
    $script:edgeRunning=$false;$script:edgeStartError='DevTools did not start';$script:edgeStops.Clear();$script:edgeWaits=0;$script:poll=0;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    $script:edgeStartError='';$script:edgeRunning=$true
    if($script:shared.ExitCode -ne 1 -or ($script:edgeStops -join ',') -ne 'False:' -or $script:edgeWaits -ne 1){throw ('Edge was left behind after a failed start: '+($script:edgeStops -join ','))}

    # サインインが要るときは、案内だけで終わらせず Edge を出して待ち、済んだらそのまま校正へ進む。
    $previousMode=$env:PDF_KOSEI_VERIFY_MODE
    try{
        $env:PDF_KOSEI_VERIFY_MODE=''
        $script:signinPlan='recover';$script:signinPolls=0;$script:poll=0;$script:showCopilotCount=0;$script:shared=New-Shared
        $clock=[Diagnostics.Stopwatch]::StartNew()
        Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50 -SigninGraceSeconds 2 -SigninWaitSeconds 30
        if($script:shared.ExitCode -ne 0){throw ('Sign-in did not continue to the review: '+$script:shared.Error)}
        if($script:showCopilotCount -ne 1 -or $clock.ElapsedMilliseconds -lt 2000){throw ('Sign-in window must open once after the grace period: '+$script:showCopilotCount)}
        if($script:statusDuringSignin -notmatch 'サインイン待ち'){throw ('Sign-in status missing: '+$script:statusDuringSignin)}
        if($script:shared.ShowCopilot){throw 'Sign-in display request was not cleared'}

        $script:signinPlan='never';$script:poll=0;$script:showCopilotCount=0;$script:shared=New-Shared
        Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50 -SigninGraceSeconds 0 -SigninWaitSeconds 2
        if($script:shared.ExitCode -ne 1 -or $script:shared.Error -notmatch 'サインインが時間内に'){throw ('Unfinished sign-in message: '+$script:shared.Error)}
        if($script:shared.Notification -notmatch '開いた Edge'){throw ('Sign-in notification missing: '+$script:shared.Notification)}

        # 自動検証では Edge を画面に出さない。
        $env:PDF_KOSEI_VERIFY_MODE='live'
        $script:showCopilotCount=0;$script:shared=New-Shared;$script:signinPlan='recover';$script:signinPolls=4
        Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50 -SigninGraceSeconds 0
        if($script:showCopilotCount){throw 'Isolated verification opened the sign-in window'}
    }finally{$env:PDF_KOSEI_VERIFY_MODE=$previousMode;$script:signinPlan=''}

    # M2: 手動の「Copilot画面を表示」と needs_user_visibility の状態遷移を分離する。
    $script:poll=0;$script:showCopilotCount=0;$script:shared=New-Shared
    $script:snapAfterManual=$null;$script:snapAfterFirstVis=$null;$script:snapAfterRepeatVis=$null;$script:snapAfterSecondVis=$null
    $runningProg=[pscustomobject]@{phase='running';stage_label='原稿との突き合わせ';stage_index=1;stage_total=1;done=1;total=2;remaining_ms=$null;remaining_label=''}
    $visProg=[pscustomobject]@{phase='needs_user_visibility';stage_label='';stage_index=1;stage_total=1;done=1;total=2;remaining_ms=$null;remaining_label=''}
    $script:pollPlan=@(
        @{ OnPoll={ $script:shared.ShowCopilot=$true }; Status=@{running=$true;needs_user_visibility=$false;job_id='0123456789abcdef0123456789abcdef';card='実行中';detail='';last_error='';progress=$runningProg} },
        @{ OnPoll={ $script:snapAfterManual=@{Show=$script:showCopilotCount;Flag=$script:shared.ShowCopilot;Notice=$script:shared.Notification;Seq=[int]$script:shared.NotificationSeq} }; Status=@{running=$false;needs_user_visibility=$true;job_id='0123456789abcdef0123456789abcdef';card='確認待ち';detail='';last_error='';progress=$visProg} },
        @{ OnPoll={ $script:snapAfterFirstVis=@{Show=$script:showCopilotCount;Notice=$script:shared.Notification;Seq=[int]$script:shared.NotificationSeq} }; Status=@{running=$false;needs_user_visibility=$true;job_id='0123456789abcdef0123456789abcdef';card='確認待ち';detail='';last_error='';progress=$visProg} },
        @{ OnPoll={ $script:snapAfterRepeatVis=@{Show=$script:showCopilotCount;Seq=[int]$script:shared.NotificationSeq} }; Status=@{running=$true;needs_user_visibility=$false;job_id='0123456789abcdef0123456789abcdef';card='実行中';detail='';last_error='';progress=$runningProg} },
        @{ OnPoll={}; Status=@{running=$false;needs_user_visibility=$true;job_id='0123456789abcdef0123456789abcdef';card='確認待ち';detail='';last_error='';progress=$visProg} },
        @{ OnPoll={ $script:snapAfterSecondVis=@{Show=$script:showCopilotCount;Notice=$script:shared.Notification;Seq=[int]$script:shared.NotificationSeq} }; Status=@{running=$false;needs_user_visibility=$false;job_id='0123456789abcdef0123456789abcdef';card='完了';detail='';last_error='';progress=$runningProg} }
    )
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    $script:pollPlan=$null
    if($script:shared.ExitCode -ne 0){throw ('M2 state transition run failed: '+$script:shared.Error)}
    if($script:snapAfterManual.Show -ne 1 -or $script:snapAfterManual.Flag){throw 'Manual ShowCopilot did not show window or clear flag'}
    if($script:snapAfterManual.Notice -match 'クリックしてください'){throw ('Manual ShowCopilot emitted wrong visibility notification: '+$script:snapAfterManual.Notice)}
    if($script:snapAfterFirstVis.Show -ne 2 -or $script:snapAfterFirstVis.Notice -notmatch 'クリックしてください' -or $script:snapAfterFirstVis.Seq -le $script:snapAfterManual.Seq){throw 'First needs_user_visibility after manual ShowCopilot did not show window or notify'}
    if($script:snapAfterRepeatVis.Show -ne 2 -or $script:snapAfterRepeatVis.Seq -ne $script:snapAfterFirstVis.Seq){throw 'Repeated needs_user_visibility poll spammed window/notification'}
    if($script:snapAfterSecondVis.Show -ne 3 -or $script:snapAfterSecondVis.Seq -le $script:snapAfterRepeatVis.Seq){throw 'Second needs_user_visibility after returning to normal mode did not re-show or re-notify'}

    # L5: タイムアウト判定が有効であること。
    $script:poll=0;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -TimeoutMinutes 0 -PollIntervalMs 50
    if($script:shared.ExitCode -ne 1 -or $script:shared.Error -notmatch '時間切れ'){throw ('Timeout was not enforced: '+$script:shared.Error)}

    Set-KoseiRoot $temp
    # 終わったら、自分で起動したアプリは終了する。2巡分の結果を保持していても先に解除する（実機 2026-10-23）。
    $script:noServer=$true;$script:serverLaunched=$false;$script:poll=0;$script:retained=2;$script:shutdownAccepted=0;$script:shutdownRejected=0;$script:processDisposed=0;$script:stoppedPids.Clear();$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    if($script:shared.ExitCode -ne 0){throw ('Owned server run failed: '+$script:shared.Error)}
    if($script:waitMs -ne 15000){throw "Expected 15s exit wait after accepted shutdown"}
    if($script:retained -ne 0 -or $script:shutdownAccepted -ne 1 -or $script:shutdownRejected -ne 0){throw ('Owned server was not stopped after a successful run: retained='+$script:retained+' accepted='+$script:shutdownAccepted+' rejected='+$script:shutdownRejected)}
    if($script:processDisposed -ne 1 -or $script:stoppedPids.Count -ne 0){throw ('Owned server process cleanup mismatch: disposed='+$script:processDisposed+' stopped='+$script:stoppedPids.Count)}

    $script:serverLaunched=$false;$script:poll=0;$script:cancelRun=$true;$script:checkpointPoll=0;$script:processDisposed=0;$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    if($script:shared.Error -notmatch '中止' -or $script:checkpointPoll -lt 2){throw 'Cancellation did not await checkpoint'}
    if(($script:shutdownBody|ConvertFrom-Json).shutdown_intent_job_id -ne '0123456789abcdef0123456789abcdef'){throw 'Cancellation acknowledgement missing from shutdown'}
    if($script:processDisposed -ne 1){throw 'Owned server process was not disposed on cancellation'}

    # M9: CDP が切れた場合でも、HTTP 経由でキャンセル・確認・/__shutdown を完遂できる。
    $script:serverLaunched=$false;$script:poll=0;$script:cancelRun=$true;$script:cdpFailInFinally=$true;$script:checkpointPoll=0;$script:httpCancelCalled=0;$script:httpAckCalled=0;$script:shutdownAccepted=0;$script:processDisposed=0;$script:stoppedPids.Clear();$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    $script:cdpFailInFinally=$false
    if($script:httpCancelCalled -ne 1 -or $script:httpAckCalled -ne 1 -or $script:shutdownAccepted -ne 1){throw ('HTTP fallback cancellation cleanup failed: cancel='+$script:httpCancelCalled+' ack='+$script:httpAckCalled+' shutdown='+$script:shutdownAccepted)}
    if(($script:shutdownBody|ConvertFrom-Json).shutdown_intent_chain_id -ne 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'){throw 'HTTP fallback shutdown intent missing chain_id'}
    if($script:processDisposed -ne 1 -or $script:stoppedPids.Count -ne 0){throw 'HTTP fallback should stop cleanly via /__shutdown and dispose process'}

    # M9: /__shutdown が 409（結果保持など）で断ったときは強制終了せず、非409障害のときだけ自起動プロセスを終了する。
    $script:serverLaunched=$false;$script:poll=0;$script:cancelRun=$true;$script:checkpointPoll=0;$script:retained=1;$script:shutdownRejected=0;$script:processDisposed=0;$script:stoppedPids.Clear();$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    $script:retained=0
    if($script:waitMs -ne 0){throw "Unexpected exit wait after 409"}
    if($script:shutdownRejected -ne 1 -or $script:stoppedPids.Count -ne 0 -or $script:processDisposed -ne 1){throw ('409 shutdown rejection must retain server and still dispose handle: rejected='+$script:shutdownRejected+' stopped='+$script:stoppedPids.Count+' disposed='+$script:processDisposed)}

    $script:serverLaunched=$false;$script:poll=0;$script:cancelRun=$true;$script:checkpointPoll=0;$script:shutdownError='The operation has timed out';$script:processDisposed=0;$script:stoppedPids.Clear();$script:shared=New-Shared
    Invoke-KoseiDropReview $paths $script:shared -PollIntervalMs 50
    $script:shutdownError='';$script:cancelRun=$false
    if($script:stoppedPids.Count -ne 1 -or $script:stoppedPids[0] -ne 43210 -or $script:processDisposed -ne 1){throw ('Non-409 shutdown failure must stop owned process and dispose handle: stopped='+($script:stoppedPids -join ',')+' disposed='+$script:processDisposed)}

    Write-Host 'PASS DropController (mocked HTTP/CDP; real session and ZIP extraction)'
} finally {
    $env:PDF_KOSEI_DATA_DIR=$previous
    $resolved=[IO.Path]::GetFullPath($temp)
    if($resolved.StartsWith([IO.Path]::GetTempPath(),[StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetFileName($resolved) -match '^kosei-controller-[0-9a-f]{32}$'){Remove-Item -LiteralPath $resolved -Recurse -Force}
}
