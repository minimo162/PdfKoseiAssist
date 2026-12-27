function Initialize-KoseiDesktopUi {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
}

# 窓の文字は、本文と見出しの2種類だけを全部の窓で共有する（見出しは進み具合の窓だけ）。
function Get-KoseiUiFont {
    param([switch]$Heading)
    $base=[Drawing.SystemFonts]::MessageBoxFont
    if($Heading){return New-Object Drawing.Font($base.FontFamily,12,[Drawing.FontStyle]::Bold)}
    return $base
}

# 完了通知（トレイの吹き出し）の差出人を「Windows PowerShell」ではなく「PDF校正アシスト」にする。
# 完了のトーストは CreateToastNotifier(AppId) で出し、差出人の表示名は利用者ごとのレジストリ（AppUserModelId）に登録する。
# 以前はプロセスの AppUserModelID も P/Invoke（Add-Type）で設定していたが、Add-Type は csc.exe を起動するため、
# csc.exe が禁止された社内PCで失敗していた（#220）。トーストの差出人には登録だけで足りるので、コンパイルはしない。
# 失敗しても校正は続ける（トーストをやめて、トレイの吹き出しで知らせる）。
$script:KoseiNotificationAppId='PdfKoseiAssist.Proofreader'
function Set-KoseiNotificationIdentity {
    param([string]$AppId=$script:KoseiNotificationAppId,[string]$DisplayName='PDF校正アシスト')
    try {
        $key='HKCU:\Software\Classes\AppUserModelId\'+$AppId
        if(!(Test-Path -LiteralPath $key)){$null=New-Item -Path $key -Force}
        $null=New-ItemProperty -LiteralPath $key -Name DisplayName -Value $DisplayName -PropertyType String -Force
        return ((Get-ItemProperty -LiteralPath $key).DisplayName -eq $DisplayName)
    } catch { return $false }
}

# 完了の知らせを、通知センターに残るトーストで出す。トレイの吹き出しは、アイコンを片付けると通知センターからも消える
# （実機で確認: 完了の通知を見落とすと、あとから確かめられなかった）。出せなかったら $false を返す（呼び出し側が吹き出しに戻す）。
# 途中の知らせ（開始・Copilot 画面のクリック待ち）も、差出人を「PDF校正アシスト」にするためトーストで出す（#220 で
# プロセスの AppUserModelID を設定しなくなり、吹き出しの差出人が「Windows PowerShell」に戻った）。途中の知らせは
# -Transient で出し、次の知らせで置き換え、完了の知らせを出すときに通知センターから取り下げる。
function Show-KoseiToastNotification {
    param([Parameter(Mandatory=$true)][string]$AppId,[string]$Title='PDF校正アシスト',[Parameter(Mandatory=$true)][string]$Message,[switch]$Transient)
    try {
        $null=[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
        $null=[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]
        $xml=New-Object Windows.Data.Xml.Dom.XmlDocument
        # 本文は行ごとに分けて並べる（トーストの文は3つまで：見出し＋2行）。
        $lines=@($Message -split "`r?`n" | Where-Object { $_ })
        if($lines.Count -gt 2){$lines=@($lines[0],(($lines[1..($lines.Count-1)]) -join ' '))}
        $body=($lines | ForEach-Object { '<text>'+[Security.SecurityElement]::Escape($_)+'</text>' }) -join ''
        $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>'+[Security.SecurityElement]::Escape($Title)+'</text>'+$body+'</binding></visual></toast>')
        $toast=New-Object Windows.UI.Notifications.ToastNotification $xml
        if($Transient){
            $toast.Tag='progress';$toast.Group='drop';$toast.ExpirationTime=[DateTimeOffset]::Now.AddHours(1)
        } else {
            try{[Windows.UI.Notifications.ToastNotificationManager]::History.Remove('progress','drop',$AppId)}catch{}
        }
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($toast)
        return $true
    } catch { return $false }
}

# 入口（Launch-KoseiAssist.ps1）が出した「起動しています…」の小さい窓を、次の画面を出すときに閉じる。
# 窓は入口が別スレッドで動かしているので、閉じる合図を送るだけでよい。
function Close-KoseiPendingLauncherSplash {
    $splash=$global:KoseiLauncherSplash
    if($splash){try{$splash.State.Close=$true}catch{};$global:KoseiLauncherSplash=$null}
}

function Show-KoseiDesktopDialog {
    param([string]$Message, [string]$Buttons='OK', [string]$Icon='Information')
    Initialize-KoseiDesktopUi
    Close-KoseiPendingLauncherSplash
    $owner=New-Object Windows.Forms.Form
    try {
        $owner.ShowInTaskbar=$false; $owner.TopMost=$true; $owner.Opacity=0
        $owner.StartPosition='CenterScreen'; $owner.Show()
        # 見えない最前面の親に持たせるだけでは、メッセージ自体は最前面にならず、Edge などの後ろに隠れた
        # （初回セットアップの「準備ができました」が見えず、完了していないように見えた。実機で確認）。
        # メッセージそのものを最前面（MB_TOPMOST）にして前面へ出す（MB_SETFOREGROUND）。
        # WScript.Shell の Popup は、渡したフラグをそのまま MessageBox に渡し、文字列も Unicode のまま扱う。
        # 以前は MessageBoxW を P/Invoke（Add-Type）で呼んでいたが、Add-Type は csc.exe を起動するため、
        # csc.exe が禁止された社内PCで失敗していた（#220）。
        $shell=$null
        try {
            $type=[int][Windows.Forms.MessageBoxButtons]$Buttons -bor [int][Windows.Forms.MessageBoxIcon]$Icon -bor 0x40000 -bor 0x10000
            $shell=New-Object -ComObject WScript.Shell
            $answer=[int]$shell.Popup($Message,0,'PDF校正アシスト',$type)
            if($answer -gt 0){return ([Windows.Forms.DialogResult]$answer).ToString()}
        } catch {} finally {if($shell){$null=[Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}}
        return [Windows.Forms.MessageBox]::Show($owner,$Message,'PDF校正アシスト',
            [Windows.Forms.MessageBoxButtons]$Buttons,[Windows.Forms.MessageBoxIcon]$Icon).ToString()
    } finally { $owner.Dispose() }
}

# 中止を押す前に、中止すると何が残らないかを伝える（押したあとに知っても遅い）。
$script:KoseiCancelConfirm='校正を中止しますか？'+"`n"+'途中までの結果は保存されません。元のファイルは変更されません。'

# どちらが英文か決められなかったとき、「はい／いいえ」ではなく、組み合わせそのものを選んでもらう。
# 返す値: 校正するファイルの番号（0 から）。やめるときは -1。
function Show-KoseiDropRoleChoice {
    param([string[]]$Names)
    Initialize-KoseiDesktopUi
    Close-KoseiPendingLauncherSplash
    $short={param($n) $n=[string]$n;if($n.Length -gt 44){$n.Substring(0,43)+'…'}else{$n}}
    $form=New-Object Windows.Forms.Form
    $choice=@{Value=-1}
    try {
        $form.Font=Get-KoseiUiFont;$form.Text='PDF校正アシスト：どちらが英文ですか';$form.TopMost=$true;$form.StartPosition='CenterScreen'
        $count=$Names.Count
        $pdfPair=$count -eq 2 -and @($Names|Where-Object{[IO.Path]::GetExtension([string]$_) -ine '.pdf'}).Count -eq 0
        if(!$pdfPair){$form.Text='PDF校正アシスト：どれを校正しますか'}
        $form.ClientSize=New-Object Drawing.Size(560,(96+$count*68));$form.FormBorderStyle='FixedDialog';$form.MaximizeBox=$false;$form.MinimizeBox=$false
        $label=New-Object Windows.Forms.Label;$label.UseCompatibleTextRendering=$false;$label.Text=$(if($pdfPair){'自動で判定できませんでした。正しい組み合わせを選んでください。'}else{'自動で判定できませんでした。校正する文書を選んでください。'});$label.SetBounds(20,14,520,24);$form.Controls.Add($label)
        for($i=0;$i -lt $count;$i++){
            $button=New-Object Windows.Forms.Button
            $others=@(0..($count-1)|Where-Object{$_ -ne $i}|ForEach-Object{$Names[$_]})
            $button.Text=if($pdfPair){'校正する英文PDF：'+(& $short $Names[$i])+"`n"+'比べる日本語原文：'+(& $short $Names[1-$i])}else{'校正する文書：'+(& $short $Names[$i])+"`n"+'比べる資料：'+$(if($others.Count -gt 1){'残りの'+($count-1)+'件'}else{& $short $others[0]})}
            $button.TextAlign='MiddleLeft';$button.SetBounds(20,(44+$i*68),520,60)
            $value=$i
            $button.Add_Click({$choice.Value=$value;$form.Close()}.GetNewClosure());$form.Controls.Add($button)
        }
        $cancel=New-Object Windows.Forms.Button;$cancel.Text='校正をやめる';$cancel.SetBounds(400,(50+$count*68),140,32)
        $cancel.Add_Click({$choice.Value=-1;$form.Close()}.GetNewClosure());$form.Controls.Add($cancel);$form.CancelButton=$cancel
        $null=$form.ShowDialog();return [int]$choice.Value
    } finally { $form.Dispose() }
}

# 「送る」の進み具合を見せる小さな画面。トレイのアイコンを探さなくても、始まったこと・待てばよいこと・止め方が分かるようにする。
# 閉じても校正は続く（隠すだけ）。トレイのアイコンの「進み具合を表示」かダブルクリックで、もう一度出せる。
function New-KoseiDropStatusForm {
    param([hashtable]$Shared)
    Initialize-KoseiDesktopUi
    $form=New-Object Windows.Forms.Form
    $form.Text='PDF校正アシスト';$form.ShowInTaskbar=$true;$form.Font=Get-KoseiUiFont
    $form.ClientSize=New-Object Drawing.Size(460,196);$form.FormBorderStyle='FixedDialog';$form.MaximizeBox=$false;$form.MinimizeBox=$false
    # 画面の中央に出すと、サインイン用に開く Edge に重なる。右下の隅に置く。
    $area=[Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $form.StartPosition='Manual';$form.Location=New-Object Drawing.Point([Math]::Max([int]$area.Left,[int]($area.Right-$form.Width-16)),[Math]::Max([int]$area.Top,[int]($area.Bottom-$form.Height-16)))
    # 対象の形式が分かる前や PDF 以外（Word・Excel など）に「PDF」と出さない。
    $headingText=if($Shared -and $Shared.StatusHeading){[string]$Shared.StatusHeading}elseif([string]$Shared.TargetName -like '*.pdf'){'PDFを校正しています'}else{'文書を校正しています'}
    $headingFont=Get-KoseiUiFont -Heading
    $heading=New-Object Windows.Forms.Label;$heading.Text=$headingText;$heading.Font=$headingFont;$heading.SetBounds(16,12,428,28)
    $target=New-Object Windows.Forms.Label;$target.Text='対象：確認しています';$target.AutoEllipsis=$true;$target.SetBounds(16,44,428,20)
    $current=New-Object Windows.Forms.Label;$current.Text='現在：準備中';$current.AutoEllipsis=$true;$current.SetBounds(16,66,428,20)
    $hint=New-Object Windows.Forms.Label;$hint.Text='この画面を閉じても校正は続きます。'+"`n"+'画面右下のアイコンから、もう一度開けます。';$hint.ForeColor=[Drawing.SystemColors]::GrayText;$hint.SetBounds(16,98,428,40)
    $close=New-Object Windows.Forms.Button;$close.Text='画面を閉じて続ける';$close.SetBounds(16,148,200,32)
    $cancel=New-Object Windows.Forms.Button;$cancel.Text='校正を中止';$cancel.SetBounds(304,148,140,32)
    # 中止の確認は、別の窓を重ねず、この窓の下半分（説明とボタンの段）に出す。場所を固定しているので、ほかの行は動かない。
    # 「校正を中止」と同じ場所には「校正を続ける」を置く（続けて2回押しても中止にならない）。
    $confirm=New-Object Windows.Forms.Panel;$confirm.Visible=$false;$confirm.SetBounds(0,90,460,106)
    $question=New-Object Windows.Forms.Label;$question.Text=$script:KoseiCancelConfirm;$question.SetBounds(16,8,428,40)
    $stop=New-Object Windows.Forms.Button;$stop.Text='校正を中止する';$stop.SetBounds(16,58,200,32)
    $keep=New-Object Windows.Forms.Button;$keep.Text='校正を続ける';$keep.SetBounds(304,58,140,32)
    $confirm.Controls.AddRange(@($question,$stop,$keep))
    foreach($label in @($heading,$target,$current,$hint,$question)){$label.UseCompatibleTextRendering=$false}
    # 確認を出している間は、下に隠れるボタンへ Tab で移れないように、説明とボタンの段ごと入れ替える。
    $setConfirm={
        param([bool]$On)
        $hint.Visible=!$On;$close.Visible=!$On;$cancel.Visible=!$On;$confirm.Visible=$On
        if($On){$null=$keep.Focus()}else{$null=$close.Focus()}
    }.GetNewClosure()
    $keep.Add_Click({& $setConfirm $false}.GetNewClosure())
    $close.Add_Click({$form.Hide()}.GetNewClosure())
    $form.Add_FormClosing({param($sender,$event) if(!$Shared.Finished){$event.Cancel=$true;& $setConfirm $false;$sender.Hide()}}.GetNewClosure())
    $form.Add_Disposed({try{$headingFont.Dispose()}catch{}}.GetNewClosure())
    $form.Controls.AddRange(@($confirm,$heading,$target,$current,$hint,$close,$cancel));$form.AcceptButton=$close
    return @{Form=$form;Heading=$heading;Target=$target;Current=$current;Cancel=$cancel;Close=$close;Confirm=$confirm;SetConfirm=$setConfirm;Stop=$stop}
}

function ConvertTo-KoseiTrayText {
    param([string]$Text)
    $text='PDF校正アシスト：'+($Text -replace '\s+',' ').Trim()
    if($text.Length -gt 63){$text=$text.Substring(0,62)+'…'}
    return $text
}

function New-KoseiTrayContext {
    param([hashtable]$Shared)
    Initialize-KoseiDesktopUi
    $context=New-Object Windows.Forms.ApplicationContext
    $menu=New-Object Windows.Forms.ContextMenuStrip
    $status=$menu.Items.Add('状況：準備中');$status.Enabled=$false
    $progressItem=$menu.Items.Add('進み具合を表示')
    $show=$menu.Items.Add('Copilot画面を表示')
    $cancel=$menu.Items.Add('中止')
    # GetNewClosure の中からは、グローバル以外の関数を名前で呼べない（入口が & で入れ子に呼ばれるため）。参照を取っておく。
    $dialog=${function:Show-KoseiDesktopDialog};$confirm=$script:KoseiCancelConfirm;$asking=@{Active=$false}
    # 進み具合の窓があるときは、その窓の中で確かめる（Invoke-KoseiDesktopWorker が入れる）。窓が無いときだけ確認の窓を出す。
    $inline=@{Ask=$null}
    $progressItem.Add_Click({$Shared.ShowStatusWindow=$true}.GetNewClosure())
    $show.Add_Click({$Shared.ShowCopilot=$true}.GetNewClosure())
    $cancel.Add_Click({
        if($asking.Active -or $Shared.CancelRequested -or $Shared.Finished){return}
        if($inline.Ask){& $inline.Ask;return}
        $asking.Active=$true
        try {
            if((& $dialog $confirm 'YesNo' 'Question') -eq 'Yes' -and !$Shared.Finished){
                $Shared.CancelRequested=$true
                $cancel.Enabled=$false
                $Shared.Status='中止しています'
            }
        } finally { $asking.Active=$false }
    }.GetNewClosure())
    $tray=New-Object Windows.Forms.NotifyIcon
    $tray.Icon=[Drawing.SystemIcons]::Application
    $tray.ContextMenuStrip=$menu;$tray.Text=ConvertTo-KoseiTrayText '準備中';$tray.Visible=$true
    $tray.Add_DoubleClick({$Shared.ShowStatusWindow=$true}.GetNewClosure())
    return @{Context=$context;Menu=$menu;StatusItem=$status;ProgressItem=$progressItem;ShowItem=$show;CancelItem=$cancel;Tray=$tray;InlineConfirm=$inline}
}

function Invoke-KoseiDesktopWorker {
    param([hashtable]$Shared,[scriptblock]$Worker,[object[]]$WorkerArguments=@(),[string]$ProgressTitle='',[switch]$StatusWindow,[switch]$ShowStatusAtStart)
    Initialize-KoseiDesktopUi
    Close-KoseiPendingLauncherSplash
    $ui=New-KoseiTrayContext $Shared
    $statusUi=$null
    if($StatusWindow){
        $statusUi=New-KoseiDropStatusForm $Shared;$ui.StatusForm=$statusUi.Form
        # 画面の「校正を中止」とトレイの「中止」は、どちらもこの窓の中の確認を出す。
        $trayCancel=$ui.CancelItem;$statusUi.Cancel.Add_Click({$trayCancel.PerformClick()}.GetNewClosure())
        $ui.InlineConfirm.Ask={
            $statusUi.Form.Show();$statusUi.Form.WindowState='Normal';$statusUi.Form.Activate()
            & $statusUi.SetConfirm $true
        }.GetNewClosure()
        $statusUi.Stop.Add_Click({
            & $statusUi.SetConfirm $false
            if($Shared.CancelRequested -or $Shared.Finished){return}
            $Shared.CancelRequested=$true;$trayCancel.Enabled=$false;$statusUi.Cancel.Enabled=$false
            $Shared.Status='中止しています'
        }.GetNewClosure())
        if($ShowStatusAtStart){$Shared.ShowStatusWindow=$true}
    }else{$ui.ProgressItem.Visible=$false}
    $progress=$null;$progressLabel=$null
    if($ProgressTitle){
        $ui.Tray.Visible=$false
        $progress=New-Object Windows.Forms.Form
        $progress.Text=$ProgressTitle;$progress.TopMost=$true;$progress.Font=Get-KoseiUiFont
        $progress.ClientSize=New-Object Drawing.Size(500,155);$progress.FormBorderStyle='FixedDialog';$progress.MaximizeBox=$false;$progress.MinimizeBox=$false
        # 画面の中央に出すと、サインイン用に開く Edge の入力欄に重なる。右下の隅に置く。
        $area=[Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        $left=[Math]::Max([int]$area.Left,[int]($area.Right-$progress.Width-16));$top=[Math]::Max([int]$area.Top,[int]($area.Bottom-$progress.Height-16))
        $progress.StartPosition='Manual';$progress.Location=New-Object Drawing.Point($left,$top)
        $progressLabel=New-Object Windows.Forms.Label;$progressLabel.UseCompatibleTextRendering=$false;$progressLabel.SetBounds(20,20,460,80)
        $progressCancel=New-Object Windows.Forms.Button;$progressCancel.Text='セットアップを中止';$progressCancel.SetBounds(330,107,150,32)
        $progressCancel.Add_Click({$Shared.CancelRequested=$true;$progressCancel.Enabled=$false}.GetNewClosure())
        $progress.Add_FormClosing({param($sender,$event) if(!$Shared.Finished){$event.Cancel=$true;$Shared.CancelRequested=$true;$progressCancel.Enabled=$false}}.GetNewClosure())
        $progress.Controls.AddRange(@($progressLabel,$progressCancel));$progress.Show()
    }
    # Tick は GetNewClosure で作るので、使う関数は参照で渡す（New-KoseiTrayContext と同じ理由）。
    $trayText=${function:ConvertTo-KoseiTrayText};$dialog=${function:Show-KoseiDesktopDialog};$toast=${function:Show-KoseiToastNotification};$roleChoice=${function:Show-KoseiDropRoleChoice}
    $workerShell=[powershell]::Create()
    $async=$null
    $timer=New-Object Windows.Forms.Timer
    # 通知（トレイの吹き出し）は、アイコンを片付けると Windows に届く前に取り下げられる（差出人を「PDF校正アシスト」に
    # してから、完了の通知だけが出なくなった）。最後の通知を出したら、少し待ってからアイコンを片付ける。
    $state=@{Busy=$false;LastStatus=$null;Notification='';NotificationSeq=0;Ended=$false;NotifiedAt=[DateTime]::MinValue;ExitAt=[DateTime]::MinValue}
    try {
        $null=$workerShell.AddScript($Worker.ToString())
        foreach($argument in $WorkerArguments){$null=$workerShell.AddArgument($argument)}
        $async=$workerShell.BeginInvoke()
        $timer.Interval=100
        $timer.Add_Tick({
            if($state.Busy){return}
            if($state.Ended){
                if([DateTime]::UtcNow -ge $state.ExitAt){$timer.Stop();$ui.Context.ExitThread()}
                return
            }
            $state.Busy=$true
            try {
                $currentStatus=[string]$Shared.Status
                if($currentStatus -ne $state.LastStatus){
                    $state.LastStatus=$currentStatus
                    $ui.Tray.Text=& $trayText $currentStatus
                    $ui.StatusItem.Text='状況：'+$currentStatus
                    if($progressLabel){$progressLabel.Text=$currentStatus}
                }
                if($statusUi){
                    if($Shared.StatusHeading -and $statusUi.Heading.Text -ne [string]$Shared.StatusHeading){$statusUi.Heading.Text=[string]$Shared.StatusHeading}
                    $currentLine='現在：'+$currentStatus
                    if($statusUi.Current.Text -ne $currentLine){$statusUi.Current.Text=$currentLine}
                    if($Shared.TargetName){
                        $targetLine='対象：'+[string]$Shared.TargetName
                        if($statusUi.Target.Text -ne $targetLine){$statusUi.Target.Text=$targetLine}
                    }
                    if($Shared.CancelRequested){$statusUi.Cancel.Enabled=$false;if($statusUi.Confirm.Visible){& $statusUi.SetConfirm $false}}
                    if($Shared.ShowStatusWindow){$Shared.ShowStatusWindow=$false;$statusUi.Form.Show();$statusUi.Form.WindowState='Normal';$statusUi.Form.Activate()}
                }
                $notifSeq=[int]$Shared.NotificationSeq
                if($Shared.Notification -and ($Shared.Notification -ne $state.Notification -or $notifSeq -ne $state.NotificationSeq)){
                    $state.Notification=[string]$Shared.Notification
                    $state.NotificationSeq=$notifSeq
                    $shown=$false
                    if($Shared.NotificationAppId){$shown=& $toast -AppId ([string]$Shared.NotificationAppId) -Message $state.Notification -Transient}
                    if(!$shown){$ui.Tray.ShowBalloonTip(5000,'PDF校正アシスト',$state.Notification,[Windows.Forms.ToolTipIcon]::Info);$state.NotifiedAt=[DateTime]::UtcNow}
                }
                if($Shared.RoleChoice){
                    $names=@($Shared.RoleChoice);$Shared.RoleChoice=$null
                    # 選ぶ窓を進み具合の窓に重ねない（選び終わったら戻す）。
                    $reopen=$statusUi -and $statusUi.Form.Visible
                    if($reopen){$statusUi.Form.Hide()}
                    $Shared.Answer=& $roleChoice $names
                    if($reopen){$statusUi.Form.Show()}
                }
                if($async.IsCompleted){
                    $state.Ended=$true
                    try{$null=$workerShell.EndInvoke($async)}catch{$Shared.Error=$_.Exception.Message;$Shared.ExitCode=1}
                    if($workerShell.HadErrors -and !$Shared.Error){$Shared.Error=[string]$workerShell.Streams.Error[0];$Shared.ExitCode=1}
                    $Shared.Finished=$true
                    if($progress){$progress.Hide()}
                    if($statusUi){$statusUi.Form.Hide()}
                    if($Shared.CompletionNotice -and !$Shared.Error){
                        $shown=$false;$title=if($Shared.CompletionTitle){[string]$Shared.CompletionTitle}else{'PDF校正アシスト'}
                        if($Shared.NotificationAppId){$shown=& $toast -AppId ([string]$Shared.NotificationAppId) -Title $title -Message ([string]$Shared.CompletionNotice)}
                        if(!$shown){$ui.Tray.ShowBalloonTip(5000,$title,[string]$Shared.CompletionNotice,[Windows.Forms.ToolTipIcon]::Info);$state.NotifiedAt=[DateTime]::UtcNow}
                    }
                    # 失敗・中止で終わったときは、途中の知らせ（「校正を始めました」など）を通知センターに残さない。
                    if($Shared.Error -and $Shared.NotificationAppId){try{[Windows.UI.Notifications.ToastNotificationManager]::History.Remove('progress','drop',[string]$Shared.NotificationAppId)}catch{}}
                    if($Shared.Error){$null=& $dialog ([string]$Shared.Error) 'OK' 'Error'}
                    elseif($Shared.FinalNotice){$null=& $dialog ([string]$Shared.FinalNotice) 'OK' 'Information'}
                    $linger=$state.NotifiedAt.AddSeconds(8)
                    $state.ExitAt=$(if($linger -gt [DateTime]::UtcNow){$linger}else{[DateTime]::UtcNow})
                }
            } catch {
                if(!$Shared.Error){$Shared.Error=$_.Exception.Message}
                $Shared.ExitCode=1;$Shared.CancelRequested=$true
                $timer.Stop();$ui.Context.ExitThread()
            } finally {$state.Busy=$false}
        }.GetNewClosure())
        $timer.Start()
        [Windows.Forms.Application]::Run($ui.Context)
    } finally {
        try{$timer.Stop();$timer.Dispose()}catch{}
        try{$ui.Tray.Visible=$false;$ui.Tray.Dispose()}catch{}
        try{$ui.Menu.Dispose()}catch{}
        try{$ui.Context.Dispose()}catch{}
        if($progress){$Shared.Finished=$true;try{$progress.Close();$progress.Dispose()}catch{}}
        if($statusUi){$Shared.Finished=$true;try{$statusUi.Form.Close();$statusUi.Form.Dispose()}catch{}}
        if(!$state.Ended){
            $Shared.CancelRequested=$true
            if($async -and !$async.IsCompleted){
                $graceMs=if($Shared.Contains('ShutdownWaitMs')){[int]$Shared.ShutdownWaitMs}else{10000}
                try{$null=$async.AsyncWaitHandle.WaitOne($graceMs)}catch{}
            }
            if($async -and $async.IsCompleted){
                try{$null=$workerShell.EndInvoke($async)}catch{}
            } elseif($async) {
                try{$workerShell.Stop()}catch{}
            }
        }
        try{$workerShell.Dispose()}catch{}
    }
}

function Show-KoseiSetupChoice {
    Initialize-KoseiDesktopUi
    Close-KoseiPendingLauncherSplash
    $form=New-Object Windows.Forms.Form
    $choice=@{Value='Cancel'}
    try {
        $form.Font=Get-KoseiUiFont;$form.Text='PDF校正アシスト：「送る」への登録';$form.TopMost=$true;$form.StartPosition='CenterScreen'
        $form.ClientSize=New-Object Drawing.Size(510,100);$form.FormBorderStyle='FixedDialog';$form.MaximizeBox=$false;$form.MinimizeBox=$false
        $label=New-Object Windows.Forms.Label;$label.UseCompatibleTextRendering=$false;$label.Text='「送る」に登録済みです。サインインもやり直すときは、登録し直してください。';$label.SetBounds(20,16,470,24);$form.Controls.Add($label)
        $options=@(@('登録し直す','Register'),@('「送る」から削除する','Remove'),@('登録をそのままにする','Cancel'))
        for($i=0;$i -lt $options.Count;$i++){
            $button=New-Object Windows.Forms.Button;$button.Text=$options[$i][0];$button.SetBounds((20+$i*160),52,150,32)
            $value=$options[$i][1]
            $button.Add_Click({$choice.Value=$value;$form.Close()}.GetNewClosure());$form.Controls.Add($button)
        }
        $null=$form.ShowDialog();return $choice.Value
    }finally{$form.Dispose()}
}
