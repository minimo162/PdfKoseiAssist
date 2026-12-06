$ErrorActionPreference='Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'src/CopilotClient.ps1')
$script:starts=0;$script:writes=0;$script:waits=0;$script:states=New-Object 'System.Collections.Generic.List[string]'
function Start-KoseiCopilotEdge {param($Settings,[switch]$FreshLaunchTarget) if(!$FreshLaunchTarget){throw 'Ordinary launch must be fresh'};$script:starts++}
function Get-KoseiCopilotPage {param($Settings) return @{webSocketDebuggerUrl='ws://fixture'}}
function Set-KoseiEdgeWindowMinimized {param($Settings,$Page,$Reason)}
function Write-KoseiWarmupStatus {param($State,$Detail) $script:writes++}
$script:waitUrls=@('https://login.microsoftonline.com/')
function Wait-KoseiCopilotInputReady {
    param($WsUrl,$Settings,$TimeoutSeconds,$OnWaiting,$ShouldCancel)
    $script:waits++;$script:timeout=$TimeoutSeconds
    if($ShouldCancel -and (& $ShouldCancel)){throw 'cancelled'}
    foreach($u in $script:waitUrls){& $OnWaiting $u}
    return $true
}
# 猶予を超えてログイン画面に留まったときだけ signin_required を出す（ここでは猶予0秒で即確定）。
$script:KoseiSigninConfirmSeconds=0
$result=Invoke-KoseiCopilotWarmup -Settings @{} -OnState {param($State,$Detail) $script:states.Add($State)}
if($result.state -ne 'ready' -or $script:starts -ne 1 -or $script:timeout -ne 300 -or $script:states -notcontains 'signin_required'){throw 'Normal warmup changed'}
# 自動SSOの通過（実測 約1.7秒）: 猶予内のログイン画面では signin_required を出さず preparing のまま。
$script:KoseiSigninConfirmSeconds=3600
$script:waitUrls=@('https://login.microsoftonline.com/common/oauth2/authorize','https://login.microsoftonline.com/kmsi','https://copilot.cloud.microsoft/chat/?redirfrom=mcmToCcm')
$script:states.Clear()
$result=Invoke-KoseiCopilotWarmup -Settings @{} -ReuseExisting -PublishStatus:$false -OnState {param($State,$Detail) $script:states.Add($State)}
if($result.state -ne 'ready' -or $script:states -contains 'signin_required' -or $script:states -notcontains 'preparing'){throw ('SSO pass-through published signin_required: ' + ($script:states -join ','))}
# PromptOnMissingInput でも猶予内は出さない。
$script:waitUrls=@('https://copilot.cloud.microsoft/chat/','https://copilot.cloud.microsoft/chat/')
$script:states.Clear()
$null=Invoke-KoseiCopilotWarmup -Settings @{} -ReuseExisting -PublishStatus:$false -PromptOnMissingInput -OnState {param($State,$Detail) $script:states.Add($State)}
if($script:states -contains 'signin_required'){throw 'PromptOnMissingInput published signin_required within the grace period'}
# 猶予超過: ログイン画面が続けば signin_required を出す（ログイン画面でない待機では出さない）。
$script:KoseiSigninConfirmSeconds=0
$script:waitUrls=@('https://copilot.cloud.microsoft/chat/','https://login.live.com/oauth20_authorize.srf')
$script:states.Clear()
$null=Invoke-KoseiCopilotWarmup -Settings @{} -ReuseExisting -PublishStatus:$false -OnState {param($State,$Detail) $script:states.Add($State)}
if(@($script:states | Where-Object { $_ -eq 'signin_required' }).Count -ne 1){throw ('persistent sign-in was not published once: ' + ($script:states -join ','))}
$script:KoseiSigninConfirmSeconds=8
$script:waitUrls=@('https://login.microsoftonline.com/')
$before=$script:writes
$result=Invoke-KoseiCopilotWarmup -Settings @{} -ReuseExisting -PublishStatus:$false -TimeoutSeconds 600
if($result.state -ne 'ready' -or $script:starts -ne 1 -or $script:writes -ne $before -or $script:timeout -ne 600){throw 'Shared server warmup was replaced or overwritten'}
$result=Invoke-KoseiCopilotWarmup -Settings @{} -ReuseExisting -PublishStatus:$false -ShouldCancel {$true}
if($result.state -ne 'error' -or $result.detail -ne 'cancelled'){throw 'Warmup cancellation not propagated'}
Write-Host 'PASS CopilotWarmup (mocked browser, startup and shared-state contracts)'
