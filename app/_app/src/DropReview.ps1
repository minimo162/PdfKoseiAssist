# 「送る」のトレイ（ツールチップと右クリックメニューの「状況：」）に出す短い文（issue #182）。
# status().progress（カードを描く元の状態）から作る。画面の文字（card/detail）はログにだけ残す。
# ツールチップは接頭辞「PDF校正アシスト：」（10文字）込みで63文字までなので、本文は53文字に収める。
function ConvertTo-KoseiDropStatusText {
    param($Progress,[int]$MaxLength=53)
    if(!$Progress){return '準備中'}
    switch([string]$Progress.phase){
        'running' {break}
        'needs_user_visibility' {return 'Copilot画面の確認待ち'}
        'importing' {return '結果を取り込んでいます'}
        'done' {return '結果をまとめています'}
        default {return '準備中'}
    }
    $label=([string]$Progress.stage_label -replace '\s+',' ').Trim()
    if(!$label){$label='校正中'}
    $tail=''
    $done=0;$total=0
    [void][int]::TryParse([string]$Progress.done,[ref]$done);[void][int]::TryParse([string]$Progress.total,[ref]$total)
    if($total -gt 0){$tail=' '+$done+'/'+$total}
    $remaining=([string]$Progress.remaining_label -replace '\s+','')
    if($remaining){$tail+='・残り'+$remaining}
    if($tail.Length -gt $MaxLength-2){$tail=$tail.Substring(0,$MaxLength-2)}
    $room=$MaxLength-$tail.Length
    if($label.Length -gt $room){$label=$label.Substring(0,$room-1)+'…'}
    return $label+$tail
}

function Invoke-KoseiDropReview {
    param([string[]]$Paths, [hashtable]$Shared, [int]$TimeoutMinutes=180, [int]$PollIntervalMs=5000, [int]$SigninGraceSeconds=20, [int]$SigninWaitSeconds=290)
    $root = Get-KoseiRoot
    $settings = Get-KoseiSettings
    $version = Get-KoseiAppVersion
    $id = [guid]::NewGuid().ToString('N')
    $session = $null; $process = $null; $ownedServer=$false; $url=''; $targetId=''; $browserWs=''; $pageWs=''; $success=$false; $ownJobId=''; $pollDeadline=$null; $copilotReady=$false; $ownedEdge=$false; $closingEdge=@()
    $isolatedVerification = $env:PDF_KOSEI_VERIFY_MODE -in 'fast','live' -and $Shared.NoTray
    $signin = 'Copilot にサインインしていません。「PDF校正アシスト_初回セットアップ.cmd」を実行してサインインしてから、もう一度「送る」を実行してください。'
    function Invoke-DropHttp([string]$Path,[string]$Method='GET',[string]$Body='{}') {
        $params=@{Uri=($url.TrimEnd('/')+$Path);Method=$Method;TimeoutSec=10;UseBasicParsing=$true}
        if ($Method -eq 'POST') { $params.Body=$Body;$params.ContentType='application/json';$params.Headers=@{Origin=$url.TrimEnd('/')} }
        Invoke-RestMethod @params
    }
    function Invoke-DropApp([string]$Expression,[int]$Timeout=120) { Invoke-KoseiCdpEval -WebSocketUrl $pageWs -Expression $Expression -TimeoutSeconds $Timeout }
    function Invoke-DropManualShowCopilot {
        if ($Shared.ShowCopilot) {
            $Shared.ShowCopilot=$false
            try { $null=Invoke-DropHttp '/api/show-copilot' 'POST' } catch { Write-KoseiLog "drop id=$id manual show copilot failed: $($_.Exception.Message)" 'WARN' }
        }
    }
    function Assert-DropContinue {
        if ($Shared.CancelRequested) { throw '校正を中止しました。途中までの結果は保存していません。' }
        if ($pollDeadline -and (Get-Date) -ge $pollDeadline) { throw '時間切れのため校正を中止しました。途中までの結果は保存していません。ページ数の多いファイルは、「PDF校正アシスト起動.cmd」から範囲を分けて校正してください。' }
    }
    function Wait-Drop([int]$Milliseconds) {
        $step=[Math]::Min(100,[Math]::Max(1,$Milliseconds))
        $until=(Get-Date).AddMilliseconds($Milliseconds)
        while ((Get-Date) -lt $until) {
            Assert-DropContinue
            if ($copilotReady) { Invoke-DropManualShowCopilot }
            Start-Sleep -Milliseconds $step
        }
    }
    try {
        if (Get-Command Repair-KoseiSendToShortcut -ErrorAction SilentlyContinue) {
            $repair=Repair-KoseiSendToShortcut
            if(!$repair.ok){Write-KoseiLog ('sendto repair warning: '+$repair.error) 'WARN'}
        }
        $inputs = @(Resolve-KoseiDropInputs $Paths)
        $session = Join-Path (Get-KoseiSubDir 'drop') $id
        $null = New-Item -ItemType Directory -Path $session
        $Shared.Session=$session
        $names=@($inputs | ForEach-Object { [IO.Path]::GetFileName($_) })
        for ($i=0;$i -lt $inputs.Count;$i++) { [IO.File]::Copy($inputs[$i],(Join-Path $session ('input'+($i+1)+[IO.Path]::GetExtension($inputs[$i]).ToLowerInvariant()))) }
        [IO.File]::WriteAllText((Join-Path $session 'session.json'),(@{id=$id;names=$names;version=$version} | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
        Write-KoseiLog "drop start version=$version app=$root id=$id files=$($names -join ',')"
        foreach ($port in $settings.server_ports) {
            try { $health=Invoke-RestMethod -Uri "http://127.0.0.1:$port/__health" -TimeoutSec 1 -UseBasicParsing } catch { continue }
            if ($health.ok -eq $true) {
                $healthApp = if ($health -is [System.Collections.IDictionary]) { [string]$health['app'] } elseif ($health.PSObject.Properties.Name -contains 'app') { [string]$health.app } else { '' }
                if (-not [string]::IsNullOrWhiteSpace($healthApp) -and $healthApp -ne 'pdf-kosei-assist') { continue }
                if ([string]$health.version -ne $version) { throw ('別の版のアプリが起動中です（起動中: v'+$(if($health.version){[string]$health.version}else{'不明'})+' / この操作: v'+$version+'）。アプリ画面の「アプリを終了」で終了してから、もう一度「送る」を実行してください。アプリの画面が見当たらないときは、少し待ってからやり直すか、パソコンを再起動してください。') }
                $url="http://127.0.0.1:$port/";break
            }
        }
        if (!$url) {
            $start=Get-Date
            $process=Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+(Join-Path $root 'Start-KoseiAssist.ps1')+'"'),'-NoBrowser','-DropMode')
            $ownedServer=$true
            $urlFile=Get-KoseiLocalAppUrlPath
            while ((Get-Date)-lt $start.AddSeconds(60)) {
                Assert-DropContinue
                if ((Test-Path -LiteralPath $urlFile) -and (Get-Item -LiteralPath $urlFile).LastWriteTime -ge $start) {
                    $candidate=[IO.File]::ReadAllText($urlFile).Trim()
                    try { $health=Invoke-RestMethod -Uri ($candidate+'__health') -TimeoutSec 1 -UseBasicParsing; if($health.ok -and $health.version -eq $version){$url=$candidate;break} } catch {}
                }
                if ($process.HasExited) { throw ('アプリを起動できませんでした。もう一度「送る」を実行してください。直らないときは、'+(Get-KoseiStartupLogPath)+' を管理者に渡してください。') }
                Wait-Drop 250
            }
            if (!$url) { throw 'アプリが60秒以内に起動しませんでした。もう一度「送る」を実行してください。直らないときは「PDF校正アシスト起動.cmd」をダブルクリックして、画面で校正してください。' }
        }
        $Shared.Url=$url
        $ready=Invoke-DropHttp '/api/ready-state'
        if ($ready.job_running) { throw '別の校正を実行中です。終わってから、もう一度「送る」を実行してください。' }
        $Shared.Status='Copilotの準備を待っています'
        $showAt=(Get-Date).AddSeconds($SigninGraceSeconds);$deadline=(Get-Date).AddSeconds(120);$signinShown=$false
        while ($ready.state -in @('preparing','signin_required') -and (Get-Date)-lt $deadline) {
            # 自動でつながらないと、利用者がサインインするまで signin_required のまま変わらない。案内だけで終わらせず、Edge を出して待つ。
            if ($ready.state -eq 'signin_required' -and !$isolatedVerification -and ($Shared.ShowCopilot -or (Get-Date) -ge $showAt)) {
                $Shared.ShowCopilot=$true
                Invoke-DropManualShowCopilot
                # 表示中にもう一度頼んでも何も起きない。出せなかったときだけ、次の回で出し直される。
                $showAt=(Get-Date).AddSeconds(15)
                if (!$signinShown) {
                    $signinShown=$true
                    # サインイン中に準備の期限で打ち切らない。bridge がサインイン画面を閉じる300秒より少し前まで待つ。
                    $deadline=(Get-Date).AddSeconds($SigninWaitSeconds)
                    $Shared.Status='サインイン待ち（開いた Edge でサインインしてください）'
                    $Shared.Notification='Copilot に自動でつながりませんでした。開いた Edge で、会社のアカウントでサインインしてください（見えないときはタスクバーの Edge を押す）。済むと校正が始まります。'
                    $Shared.NotificationSeq=([int]$Shared.NotificationSeq)+1
                    Write-KoseiLog "drop id=$id sign-in window requested"
                }
            }
            Wait-Drop 500;$ready=Invoke-DropHttp '/api/ready-state'
        }
        if ($signinShown -and $ready.state -eq 'signin_required') { throw 'サインインが時間内に終わらなかったため、校正を始められませんでした。もう一度「送る」を実行し、開いた Edge で会社のアカウントでサインインしてください。' }
        if ($ready.state -eq 'signin_required') { throw $signin }
        if ($signinShown) { $Shared.Status='Copilotの準備を待っています' }
        if ($ready.state -ne 'ready') { Write-KoseiLog ("drop id=$id ready-state="+[string]$ready.state+' detail='+[string]$ready.detail) 'WARN'; throw 'Copilot の画面が時間内に準備できませんでした。少し待ってから、もう一度「送る」を実行してください。' }
        # bridge のプロファイルとは別に、ローカルアプリ専用の窓を用意する。
        if(!(Test-KoseiDevTools -Port ([int]$settings.cdp_port))){
            Write-KoseiLog "drop id=$id local Edge is not running; starting it" 'WARN'
            $Shared.Status='Copilotの準備を待っています'
            $ownedEdge=$true
            Start-KoseiCopilotEdge -Settings $settings
        }
        $copilotReady=$true
        $browser=Invoke-RestMethod -Uri ('http://127.0.0.1:'+$settings.cdp_port+'/json/version') -UseBasicParsing
        $browserWs=[string]$browser.webSocketDebuggerUrl
        $created=Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Target.createTarget' -Params @{url='about:blank';newWindow=$true;background=$false;left=-32000;top=0;width=1200;height=900} -TimeoutSeconds 20
        if ($created.error) { throw '校正の準備に失敗しました。PDF校正アシスト用の Edge の画面をすべて閉じてから、もう一度「送る」を実行してください。' }
        $targetId=[string]$created.result.targetId
        $window=Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Browser.getWindowForTarget' -Params @{targetId=$targetId}
        $null=Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Browser.setWindowBounds' -Params @{windowId=[int]$window.result.windowId;bounds=@{left=-32000;top=0;width=1200;height=900}}
        for($i=0;$i -lt 30;$i++) {
            $target=@(Get-KoseiCdpTargets -Port ([int]$settings.cdp_port) | Where-Object { $_.id -eq $targetId }) | Select-Object -First 1
            if($target.webSocketDebuggerUrl){$pageWs=[string]$target.webSocketDebuggerUrl;break};Wait-Drop 200
        }
        if(!$pageWs){throw '校正の準備に失敗しました。PDF校正アシスト用の Edge の画面をすべて閉じてから、もう一度「送る」を実行してください。'}
        $null=Invoke-KoseiCdpMethod -WebSocketUrl $pageWs -Method 'Page.navigate' -Params @{url=($url+'?drop='+$id)}
        $hookVersion='';$deadline=(Get-Date).AddSeconds(60)
        while((Get-Date)-lt $deadline){try{$hookVersion=[string](Invoke-DropApp 'window.__koseiAutomation && window.__koseiAutomation.version' 5)}catch{};if($hookVersion){break};Wait-Drop 250}
        if(!$hookVersion){throw 'アプリの画面が時間内に開きませんでした。もう一度「送る」を実行してください。'}
        if($hookVersion -ne $version){throw ('別の版のアプリ画面です（画面: v'+$hookVersion+' / この操作: v'+$version+'）。アプリを終了してやり直してください。')}
        $visibility=Invoke-DropApp 'document.visibilityState' 5
        if($visibility -ne 'visible'){throw '校正用の画面を表示できませんでした。もう一度「送る」を実行してください。直らないときは「PDF校正アシスト起動.cmd」をダブルクリックして、画面で校正してください。'}
        $languages=@();$japaneseOnly=$false
        # 形式は拡張子で決まるので、PDF 以外も読めるよう元のファイル名を一緒に渡す。
        if($inputs.Count -ge 2){for($i=1;$i -le $inputs.Count;$i++){$detected=Invoke-DropApp ("window.__koseiAutomation.detectLanguage('/api/drop/$id/input/$i',"+($names[$i-1]|ConvertTo-Json -Compress)+")");$languages += [string]$detected.language}}
        if($inputs.Count -eq 1){
            # 1つだけ送られたときは、日本語の文書かどうかを見る。日本語の文書だけなら、英文として校正せず、
            # 日本語の資料そのものの整合性チェック（画面の「文書全体の点検だけ」と同じ）を行う。
            $single='';try{$single=[string](Invoke-DropApp ("window.__koseiAutomation.detectLanguage('/api/drop/$id/input/1',"+($names[0]|ConvertTo-Json -Compress)+")")).language}catch{Write-KoseiLog "drop id=$id language check skipped: $($_.Exception.Message)" 'WARN'}
            $japaneseOnly=($single -eq '日本語')
        }
        $assignment=Get-KoseiDropAssignment -Names $names -Languages $languages
        if($assignment.needs_prompt){
            if($Shared.NoTray){throw '英文を判定できません。ファイル名に _en または _ja を付けてください。'}
            # 「はい／いいえ」ではなく、「校正する英文PDF／比較する日本語原稿」の組み合わせを選んでもらう（DesktopUi）。
            $Shared.Answer=$null;$Shared.Status='どちらが英文か選んでください';$Shared.RoleChoice=@($names)
            while($null -eq $Shared.Answer){Wait-Drop 100}
            $answer=[int]$Shared.Answer
            if($answer -lt 0 -or $answer -ge $names.Count){throw '校正を中止しました。'}
            $assignment.target=$answer;$assignment.references=@(0..($names.Count-1)|Where-Object{$_ -ne $answer});$assignment.reference=$assignment.references[0]
        }
        $targetIndex=[int]$assignment.target;$refIndex=[int]$assignment.reference;$refIndexes=@($assignment.references)
        $Shared.TargetName=[string]$names[$targetIndex]
        $Shared.StatusHeading=$(if([IO.Path]::GetExtension($names[$targetIndex]) -ine '.pdf'){'文書を校正しています'}elseif($japaneseOnly){'日本語PDFの整合性を確認しています'}else{'英文PDFを校正しています'})
        $Shared.Notification=Get-KoseiDropStartNotification -TargetName $names[$targetIndex] -ReferenceName $(if($refIndexes.Count -gt 1){$names[$refIndex]+' ほか'+($refIndexes.Count-1)+'件'}elseif($refIndex -ge 0){$names[$refIndex]}else{''}) -JapaneseOnly:$japaneseOnly
        $Shared.NotificationSeq=([int]$Shared.NotificationSeq)+1
        $display=$names[$targetIndex] | ConvertTo-Json -Compress
        # 英文と原稿を別々に読み込み、読めなかった方だけを名指しする。
        # 技術的なエラー文（パスワード付き・壊れている）は利用者に見せず、ログにだけ残す。
        try { $null=Invoke-DropApp ("window.__koseiAutomation.loadTarget('/api/drop/$id/input/"+($targetIndex+1)+"',"+$display+")") } catch {
            Write-KoseiLog "drop id=$id target load failed: $($_.Exception.Message)" 'WARN'
            throw (Get-KoseiDropLoadFailureMessage -Role $(if($japaneseOnly){'japanese'}else{'target'}) -Name $names[$targetIndex] -Detail $_.Exception.Message)
        }
        foreach($r in $refIndexes){
            $display=$names[$r]|ConvertTo-Json -Compress
            # 1つ目は従来どおり入れ替え、2つ目からは追加する。
            $loader=if($r -eq $refIndex){'loadReference'}else{'addReference'}
            try { $null=Invoke-DropApp ("window.__koseiAutomation.$loader('/api/drop/$id/input/"+($r+1)+"',"+$display+")") } catch {
                Write-KoseiLog "drop id=$id reference load failed: $($_.Exception.Message)" 'WARN'
                throw (Get-KoseiDropLoadFailureMessage -Role reference -Name $names[$r] -Detail $_.Exception.Message)
            }
        }
        $null=Invoke-DropApp 'window.__koseiAutomation.selectAllPages()'
        if($refIndex -ge 0){$null=Invoke-DropApp 'window.__koseiAutomation.autoReferenceRange()'}
        Assert-DropContinue
        $ready=Invoke-DropHttp '/api/ready-state';if($ready.job_running){throw '別の校正を実行中です。終わってから、もう一度「送る」を実行してください。'}
        $Shared.Status='準備中'
        $singleLiveTurn = $isolatedVerification -and $env:PDF_KOSEI_VERIFY_MODE -eq 'live'
        $startAction = if ($singleLiveTurn -and $refIndex -ge 0) {
            'window.__koseiAutomation.startConsistency({sectionWidth:1, overlap:0, combined:true, noRef:false, profile:"consistency1"})'
        } elseif ($japaneseOnly) { 'window.__koseiAutomation.startDocumentCheck()' }
        elseif ($singleLiveTurn) { 'window.__koseiAutomation.startProofread({samples:1})' }
        else { 'window.__koseiAutomation.startFull()' }
        $null=Invoke-DropApp $startAction
        $started=Get-Date;$pollDeadline=$started.AddMinutes($TimeoutMinutes);$seenRunning=$false;$lastStatus='';$visibilityShown=$false
        while($true){
            Assert-DropContinue
            $status=Invoke-DropApp 'window.__koseiAutomation.status()' 15
            if($status.job_id){$ownJobId=[string]$status.job_id}
            if($status.running){$seenRunning=$true}
            $description=([string]$status.card+' '+[string]$status.detail).Trim()
            if($description -ne $lastStatus){Write-KoseiLog "drop id=$id $description";$lastStatus=$description}
            if(!$Shared.CancelRequested){$Shared.Status=ConvertTo-KoseiDropStatusText $status.progress}
            Invoke-DropManualShowCopilot
            $isVisibilityPhase=($status.progress -and [string]$status.progress.phase -eq 'needs_user_visibility')
            $needsVisibility=[bool]$status.needs_user_visibility -or $isVisibilityPhase -or ($status.running -and $description -match 'needs_user_visibility|クリックしてください|表示操作')
            if($needsVisibility){
                if ($isolatedVerification) { throw 'Verification requires Copilot to stay offscreen.' }
                if(!$visibilityShown){
                    $null=Invoke-DropHttp '/api/show-copilot' 'POST'
                    $visibilityShown=$true
                    $Shared.Notification='Edge の Copilot 画面を一度クリックしてください。クリックすると校正が続きます。'
                    $Shared.NotificationSeq=([int]$Shared.NotificationSeq)+1
                }
                if($status.needs_user_visibility -or $isVisibilityPhase){
                    Wait-Drop $PollIntervalMs;continue
                }
            } else {
                $visibilityShown=$false
            }
            if(!$status.running){
                if($seenRunning){break}
                if($status.last_error){if($status.last_error -match '428|signin|サインイン'){throw $signin};Write-KoseiLog ("drop id=$id last_error="+[string]$status.last_error) 'WARN';throw '校正を開始できませんでした。もう一度「送る」を実行してください。直らないときは「PDF校正アシスト起動.cmd」をダブルクリックして、画面で校正してください。'}
                if(((Get-Date)-$started).TotalSeconds -ge 10){throw '校正を開始できませんでした。もう一度「送る」を実行してください。直らないときは「PDF校正アシスト起動.cmd」をダブルクリックして、画面で校正してください。'}
            }
            Wait-Drop $PollIntervalMs
        }
        $pollDeadline=$null
        $Shared.Status='レポートを作成しています'
        $packets=Invoke-DropApp 'window.__koseiAutomation.packets()'
        $failed=@($packets|Where-Object{$_.status -ne 'done' -and $_.status -ne 'completed' -and $_.status -ne 'success' -and $_.status -ne 'warning'}).Count
        if ($isolatedVerification -and !$failed) {
            if ($ownJobId -notmatch '^[0-9a-f]{32}$') { throw 'Verification did not observe a review job.' }
            # The app releases the server result after successful import.
            $observed = @(Invoke-DropApp 'window.__koseiAutomation.importedAnswerSummary()')
            if (!$observed.Count -or ($singleLiveTurn -and $observed.Count -ne 1)) {
                throw 'Verification did not recover the required Copilot JSON response.'
            }
            $audit = Join-Path (Get-KoseiSubDir 'runtime') 'verify-responses.json'
            [IO.File]::WriteAllText($audit,(ConvertTo-Json -InputObject $observed -Depth 4),[Text.UTF8Encoding]::new($false))
        }
        $report=Invoke-DropApp ("window.__koseiAutomation.exportReportZip('/api/drop/$id/report')") 300
        $result=Expand-KoseiDropReport -ZipPath (Join-Path $session 'report.zip') -TargetPath $inputs[$targetIndex] -Incomplete:($failed -gt 0)
        $Shared.Result=$result.path
        if ($env:PDF_KOSEI_VERIFY_MODE -in 'fast','live' -and $Shared.NoTray) {
            Write-KoseiLog "drop id=$id verified output ready"
        } elseif($settings.drop_open_report -ne $false){
            $null=Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-STA','-File',('"'+(Join-Path $result.path '_data/report-server.ps1')+'"'))
        }else{$null=Start-Process explorer.exe -ArgumentList ('"'+$result.path+'"')}
        # 完了の知らせは組み立ててから1回で渡す（途中の文を通知にしない）。通知センターに残る形で出す（DesktopUi）。
        # 通知はあとから通知センターで見返すので、何の結果か（ファイル名）と、どこにあるかを入れる。
        $leaf=[IO.Path]::GetFileName($result.path)
        $done='確認候補：'+$report.findings+'件'
        if($failed){$done+='（一部の範囲を確認できませんでした：'+$failed+'件。レポートで確認してください）'}
        $done+="`n"+$(if($result.fallback){'元のフォルダに保存できなかったため、ドキュメントの「PDF校正アシスト結果」の「'+$leaf+'」に保存しました。'}else{'結果は元の'+$(if([IO.Path]::GetExtension($names[$targetIndex]) -ieq '.pdf'){'PDF'}else{'ファイル'})+'と同じフォルダの「'+$leaf+'」に保存しました。'})
        $Shared.CompletionTitle='「'+$names[$targetIndex]+'」の'+$(if($japaneseOnly){'整合性チェック'}else{'校正'})+'が終わりました'
        $Shared.CompletionNotice=$done
        # 通知はすぐ消えることがあるので、見落とすと困る知らせ（一部未完了・保存先の変更）は画面でも出す。
        if($failed -or $result.fallback){$Shared.FinalNotice=$Shared.CompletionTitle+'。'+"`n"+$done}
        $Shared.ExitCode=if($failed){2}else{0};$success=$true
    } catch {
        $Shared.Error=[string]$_.Exception.Message
        # 技術的なエラー文（ブラウザー操作・通信の詳細）は利用者に見せず、ログにだけ残して分かる文に置き換える。
        if($Shared.Error -match 'JavaScript evaluation failed|Uncaught|exceptionId|WebSocket|webSocketDebuggerUrl|/api/drop/|Unable to connect|リモート サーバーに接続できません|The operation has timed out|操作はタイムアウト'){
            Write-KoseiLog "drop id=$id technical error: $($Shared.Error)" 'ERROR'
            $Shared.Error='校正を続けられませんでした。もう一度「送る」を実行してください。直らないときは、はじめにお読みください.txt の「どれにも当てはまらない」の手順で管理者に連絡してください。'
        }
        foreach($inputPath in $Paths){if($inputPath){$Shared.Error=$Shared.Error.Replace($inputPath,[IO.Path]::GetFileName($inputPath))}}
        $Shared.ExitCode=1
        Write-KoseiLog "drop id=$id error=$($Shared.Error)" 'ERROR'
    } finally {
        $pollDeadline=$null
        $shutdownBody='{}'
        if(!$success){
            $cancelSent=$false
            if($pageWs){
                try {
                    $status=Invoke-DropApp 'window.__koseiAutomation.status()' 5
                    if($status.job_id){$ownJobId=[string]$status.job_id}
                    if($status.running -or $status.needs_user_visibility){$null=Invoke-DropApp 'window.__koseiAutomation.cancel()' 10;$cancelSent=$true}
                } catch { Write-KoseiLog "drop id=$id CDP cancellation cleanup could not be confirmed: $($_.Exception.Message)" 'WARN' }
            }
            if($url -and $ownJobId){
                try {
                    $deadline=(Get-Date).AddSeconds(30)
                    $job=$null
                    do{
                        $job=Invoke-DropHttp ('/api/review/jobs/'+$ownJobId)
                        if(!$cancelSent -and $job.mode -in @('queued','running')){
                            try{$null=Invoke-DropHttp '/api/review/cancel' 'POST' '{}';$cancelSent=$true}catch{}
                        }
                        $checkpointPending=$job.mode -eq 'cancelled' -and !$job.recovery_checkpoint_ready -and !$job.recovery_acknowledged
                        if($job.mode -notin @('queued','running') -and !$checkpointPending){break}
                        Start-Sleep -Milliseconds 200
                    }while((Get-Date)-lt $deadline)
                    if($ownedServer -and $job -and $job.mode -eq 'cancelled' -and $job.result_retained -and $job.recovery_checkpoint_ready){
                        $ack=$null
                        if($pageWs){
                            try{
                                $stateJson=$job|ConvertTo-Json -Depth 30 -Compress
                                $ack=Invoke-DropApp ('window.__koseiAutomation.acknowledgeCancelled('+$stateJson+')') 15
                            }catch{ Write-KoseiLog "drop id=$id CDP cancel ack failed; trying HTTP fallback: $($_.Exception.Message)" 'WARN' }
                        }
                        if(!$ack){
                            $chainId=[string]$job.recovery_chain_id
                            $ackBody=@{chain_id=$chainId;discard_cancelled_only=$true}|ConvertTo-Json -Compress
                            $ack=Invoke-DropHttp ('/api/review/jobs/'+$ownJobId+'/ack') 'POST' $ackBody
                        }
                        if($ack){
                            $ackJobId=if([string]$ack.job_id){[string]$ack.job_id}else{$ownJobId}
                            $ackChainId=if([string]$ack.chain_id){[string]$ack.chain_id}else{[string]$job.recovery_chain_id}
                            $shutdownBody=@{shutdown_intent_job_id=$ackJobId;shutdown_intent_chain_id=$ackChainId}|ConvertTo-Json -Compress
                        }
                    }
                } catch { Write-KoseiLog "drop id=$id cancellation cleanup could not be confirmed: $($_.Exception.Message)" 'WARN' }
            }
        }
        if($targetId){try{$null=Invoke-KoseiCdpMethod -WebSocketUrl $browserWs -Method 'Target.closeTarget' -Params @{targetId=$targetId} -TimeoutSeconds 10}catch{}}
        # 起動したときの空の窓が残るので、タブだけでなく専用の Edge ごと閉じる。同時に動く「送る」は1つだけなので、ほかの校正は巻き込まない。
        if($ownedEdge -or $targetId){
            try{
                $closingEdge=@(Close-KoseiDropEdge -Settings $settings -OnlyIfBlank:(!$ownedEdge) -ClosedTargetId $targetId)
                if($closingEdge.Count){Write-KoseiLog "drop id=$id closing dedicated Edge"}
            }catch{Write-KoseiLog "drop id=$id closing dedicated Edge failed: $($_.Exception.Message)" 'WARN'}
        }
        # 結果フォルダへ保存し終えたら、アプリが再接続用に保持している結果は要らない。
        # 保持したままだと /__shutdown が 409 で断り、アプリ（サーバー）が動いたまま残っていた（実機 2026-10-23）。
        if($success -and $ownedServer -and $url){
            for($release=0;$release -lt 10;$release++){
                try{$held=Invoke-DropHttp '/api/review/recoverable'}catch{break}
                if(!$held.recoverable){break}
                try{$null=Invoke-DropHttp '/api/review/recoverable/ack' 'POST' '{}'}catch{Write-KoseiLog "drop id=$id releasing retained result failed: $($_.Exception.Message)" 'WARN';Start-Sleep -Milliseconds 500}
            }
        }
        $shutdownAccepted=$false
        if($ownedServer -and $url){try{
            $null=Invoke-DropHttp '/__shutdown' 'POST' $shutdownBody
            $shutdownAccepted=$true
        }catch{
            $reason=[string]$_.ErrorDetails.Message;if(!$reason){$reason=[string]$_.Exception.Message}
            $statusCode=0;try{$statusCode=[int]$_.Exception.Response.StatusCode}catch{}
            $isConflict=($statusCode -eq 409) -or ($reason -match '\b409\b|Conflict')
            if($isConflict){
                Write-KoseiLog "drop id=$id server retained (shutdown rejected): $reason" 'WARN'
            } else {
                Write-KoseiLog "drop id=$id owned server shutdown failed: $reason" 'WARN'
                if($process -and $process.Id -gt 0 -and !$process.HasExited){
                    try{Stop-Process -Id $process.Id -ErrorAction Stop}catch{Write-KoseiLog "drop id=$id fallback stop-process failed: $($_.Exception.Message)" 'WARN'}
                }
            }
        }}
        if($shutdownAccepted -and $process){
            try{
                if(!$process.WaitForExit(15000)){Write-KoseiLog "drop id=$id server still running 15s after shutdown" 'WARN'}
            }catch{Write-KoseiLog "drop id=$id server exit wait failed: $($_.Exception.Message)" 'WARN'}
        }
        if($ownedServer -and !$url -and $process -and $process.Id -gt 0 -and !$process.HasExited){try{Stop-Process -Id $process.Id -ErrorAction Stop}catch{}}
        if($process -and (($process -is [IDisposable]) -or ($null -ne $process.PSObject.Methods['Dispose']))){try{$process.Dispose()}catch{}}
        # 終了の待ちはサーバーの終了と重ね、完了の知らせを遅らせない。待つのは、次の「送る」が同じプロファイルをすぐ使えるようにするため。
        if($closingEdge.Count -and !(Wait-KoseiDropEdgeExit -Process $closingEdge)){Write-KoseiLog "drop id=$id dedicated Edge is still running after close" 'WARN'}
        if($success -and $session){
            $expected=Join-Path (Get-KoseiSubDir 'drop') $id
            if([IO.Path]::GetFullPath($session) -eq [IO.Path]::GetFullPath($expected) -and $id -match '^[0-9a-f]{32}$'){Remove-Item -LiteralPath $session -Recurse -Force}
        }
        $Shared.Finished=$true
    }
}
