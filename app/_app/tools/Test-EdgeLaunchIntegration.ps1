# Launch the production Edge client using a fresh, unsigned-in temporary
# profile and about:blank only. Never connect this test to a user's CDP port.
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$originalData=[Environment]::GetEnvironmentVariable('PDF_KOSEI_DATA_DIR')
$originalLaunch=[Environment]::GetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID')
$tempRoot=Join-Path ([IO.Path]::GetTempPath()) ('kosei-edge-isolated-'+[guid]::NewGuid().ToString('N')+' テスト User')
$listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$listener.Start();$port=$listener.LocalEndpoint.Port;$listener.Stop()
$version=$null;$settings=$null;$otherPort=0
try {
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_DATA_DIR',$tempRoot)
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID',[guid]::NewGuid().ToString('N'))
    . (Join-Path $root 'src/Paths.ps1')
    Set-KoseiRoot -Root $root
    . (Join-Path $root 'src/Settings.ps1')
    . (Join-Path $root 'src/CopilotClient.ps1')
    $settings=Get-KoseiDefaultSettings
    $settings.cdp_port=$port; $settings.browser_display_mode='offscreen'
    Start-KoseiCopilotEdge -Settings $settings
    $version=Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 5
    $reply=Invoke-KoseiCdpMethod -WebSocketUrl $version.webSocketDebuggerUrl -Method 'Browser.getVersion'
    if($reply.error -or -not $reply.result.product){throw 'production CDP failed'}
    Write-Host 'PASS fresh Edge with spaced Unicode profile; production originless CDP works'

    $page=@(Get-KoseiCdpTargets -Port $port | Where-Object {$_.type -eq 'page'}) | Select-Object -First 1
    $window=Invoke-KoseiCdpMethod -WebSocketUrl $version.webSocketDebuggerUrl -Method 'Browser.getWindowForTarget' -Params @{targetId=[string]$page.id}
    $bounds=$window.result.bounds
    if($bounds.windowState -ne 'normal' -or $bounds.left -gt -10000){throw 'offscreen window was minimized or onscreen'}
    $visible=Invoke-KoseiCdpEval -WebSocketUrl $page.webSocketDebuggerUrl -Expression 'document.visibilityState'
    if($visible -ne 'visible'){throw 'offscreen tab is hidden; packet rendering would stall'}
    Write-Host 'PASS offscreen Edge remains normal and document.visibilityState=visible'

    # There are no accounts, documents, or network pages in this browser.
    $ws=[Net.WebSockets.ClientWebSocket]::new()
    $cts=[Threading.CancellationTokenSource]::new(5000)
    $ws.Options.SetRequestHeader('Origin','https://example.invalid')
    $rejected=$false
    try { $null=$ws.ConnectAsync([uri]$version.webSocketDebuggerUrl,$cts.Token).GetAwaiter().GetResult() }
    catch { $rejected=($_.Exception.ToString() -match '403') }
    finally { $ws.Dispose();$cts.Dispose() }
    if(-not $rejected){throw 'foreign Origin was not rejected with HTTP 403'}
    $reply=Invoke-KoseiCdpMethod -WebSocketUrl $version.webSocketDebuggerUrl -Method 'Browser.getVersion'
    if($reply.error -or -not $reply.result.product){throw 'browser became unavailable after rejection'}
    Write-Host 'PASS isolated browser rejects foreign Origin with 403 and still accepts product CDP'

    # 別プロファイルの Edge を並べ、製品の終了処理が「送る」専用の Edge だけを終わらせることを確かめる。
    $listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0);$listener.Start();$otherPort=$listener.LocalEndpoint.Port;$listener.Stop()
    $otherProfile=Join-Path $tempRoot 'other-edge-profile'
    Start-Process -FilePath (Get-KoseiEdgePath) -WindowStyle Hidden -ArgumentList @("--remote-debugging-port=$otherPort",('--user-data-dir="{0}"' -f $otherProfile),'--no-first-run','--disable-sync','--window-position=-32000,-32000','about:blank')
    if(!(Wait-KoseiDevTools -Port $otherPort)){throw 'second isolated Edge did not start'}
    $dropProfile=Get-KoseiSubDir 'drop-edge-profile'
    if(@(Get-KoseiDropEdgeProcess -Port $port -ProfileDir $dropProfile).Count -ne 1){throw 'dedicated Edge process was not identified'}
    # 使用中の画面があれば、使い回した Edge は閉じない。
    $used=Invoke-KoseiCdpMethod -WebSocketUrl $version.webSocketDebuggerUrl -Method 'Target.createTarget' -Params @{url='data:text/html,in-use'}
    Start-Sleep -Milliseconds 500
    if(@(Close-KoseiDropEdge -Settings $settings -OnlyIfBlank).Count -or !(Test-KoseiDevTools -Port $port)){throw 'reused Edge with an open page was closed'}
    $closing=@(Close-KoseiDropEdge -Settings $settings -OnlyIfBlank -ClosedTargetId ([string]$used.result.targetId))
    if($closing.Count -ne 1 -or !(Wait-KoseiDropEdgeExit -Process $closing)){throw ('dedicated Edge did not exit: count='+$closing.Count+' '+(@(Get-KoseiDropEdgeProcess -Port $port -ProfileDir $dropProfile|ForEach-Object{'threads='+$_.ThreadCount+' handles='+$_.HandleCount}) -join ',')+' pages='+(@(Get-KoseiCdpTargets -Port $port|ForEach-Object{$_.type+' '+$_.url}) -join ', '))}
    if(Test-KoseiDevTools -Port $port){throw 'dedicated Edge is still running'}
    # 自分から終わらない場合の強制終了も、確かめた専用の Edge にだけ効く。
    Start-KoseiCopilotEdge -Settings $settings
    $closing=@(Close-KoseiDropEdge -Settings $settings)
    if($closing.Count -ne 1 -or !(Wait-KoseiDropEdgeExit -Process $closing -TimeoutSeconds 0)){throw ('dedicated Edge could not be stopped: count='+$closing.Count)}
    if(!(Test-KoseiDevTools -Port $otherPort)){throw 'Edge of another profile was closed'}
    Write-Host 'PASS dedicated Edge exits completely; Edge of another profile keeps running'
} catch {
    # 後片付けの失敗で、もとの原因を隠さない。
    Write-Host ('FAIL '+$_.Exception.Message+' '+$_.InvocationInfo.PositionMessage)
    throw
} finally {
    # Close only the browsers on the ephemeral ports reserved by this test.
    foreach($port in @($port,$otherPort|Where-Object{$_})){
        if(!$settings -or !(Test-KoseiDevTools -Port $port)){continue}
        try {
            $owned=Invoke-RestMethod -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 2
            $null=Invoke-KoseiCdpMethod -WebSocketUrl $owned.webSocketDebuggerUrl -Method 'Browser.close' -TimeoutSeconds 5
        } catch {}
        for($i=0;$i -lt 20 -and (Test-KoseiDevTools -Port $port);$i++){Start-Sleep -Milliseconds 500}
    }
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_DATA_DIR',$originalData)
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID',$originalLaunch)
    $resolved=[IO.Path]::GetFullPath($tempRoot)
    if(-not $resolved.StartsWith((Join-Path ([IO.Path]::GetTempPath()) 'kosei-edge-isolated-'),[StringComparison]::OrdinalIgnoreCase)){throw 'unsafe test cleanup path'}
    if(Test-Path -LiteralPath $resolved){
        $removed=$false
        # Edge はポートを閉じたあとも、しばらくプロファイルのファイルを放さない。
        for($i=0;$i -lt 70;$i++){
            # 20秒待っても残るものは、この検査の一時プロファイルで動いているものだけを止める。
            if($i -ge 40){Get-CimInstance Win32_Process -Filter "Name='msedge.exe'"|Where-Object{$_.CommandLine -and $_.CommandLine.IndexOf($resolved,[StringComparison]::OrdinalIgnoreCase) -ge 0}|ForEach-Object{try{Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop}catch{}}}
            try {Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Stop;$removed=$true;break}
            catch {Start-Sleep -Milliseconds 500}
        }
        if(-not $removed){throw 'temporary Edge profile could not be removed'}
    }
}
Write-Host 'Test-EdgeLaunchIntegration: PASS'
