function Write-BridgeEvent($Operation) {
    $event=@{op=$Operation;jobId=$null;t=[datetime]::UtcNow.ToString('o')}
    if ($context.Job) { $event.jobId=$context.Job.View.jobId }
    if ($Operation -eq 'child') {
        $event.childPid=$Shared.Browser.Child.Id
        $event.startTimeUtc=$Shared.Browser.Child.StartTime.ToUniversalTime().ToString('o')
    }
    [Threading.Monitor]::Enter($Shared.Browser)
    try {
        [IO.File]::AppendAllText((Join-Path $Options.StateDir 'mock-events.jsonl'),(ConvertTo-Json -InputObject $event -Compress)+[Environment]::NewLine)
    } finally { [Threading.Monitor]::Exit($Shared.Browser) }
}

function Start-Warmup {
    $Shared.Browser.Child=$Options.Group.Start("$PSHOME\powershell.exe",'-NoLogo -NoProfile -STA -NonInteractive -Command "Start-Sleep -Seconds 3600"')
    Write-BridgeEvent child
}

function Open-AgentChat($Url,[switch]$SkipAuto) {
    Close-BridgeTab
    Write-BridgeEvent newTab
    $session.Url=$Url
    if ($env:COPILOT_BRIDGE_MOCK_AGENT_LANDING) {
        $routes=ConvertFrom-Json -InputObject $env:COPILOT_BRIDGE_MOCK_AGENT_LANDING
        $landing=$routes.PSObject.Properties[$Url]
        if ($landing -and $landing.Name -ceq $Url) { $session.Url=$landing.Value }
    }
    $session.Origin=Assert-BridgeAgentLanding $Url $session.Url
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-family') {
        $session.Models=@('Auto','GPT-6.2','GPT-6.2 Sol','Opus 5.5','Sonnet 5.5','Think Deeper')
    } else { $session.Models=@('Auto','Limited') }
    $session.ModelsScanned=$true
    Write-BridgeEvent agentOpen
}

function Open-NewChat {
    $url=if ($Shared['MockSignedIn']) { $BridgeOrigins[0] } else { $env:COPILOT_BRIDGE_MOCK_ORIGIN }
    if (!$url) { $url=$BridgeOrigins[0] }
    $watch=[Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        Assert-BridgeActive $context
        try { $session.Origin=Get-BridgeOrigin $url; break }
        catch {
            if ($_.Exception.Message -ne 'signin_required' -or $watch.Elapsed.TotalSeconds -ge 8) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-family') {
        $Shared.Models=@('Auto','GPT-6.2','GPT-6.2 Sol','Opus 5.5','Sonnet 5.5','Think Deeper')
    } else { $Shared.Models=@('Auto','Limited','Second') }
    $Shared.ModelsScanned=$true
    $session.Turns=0
    $session.Url=$url
    Write-BridgeEvent newChat
    $until=[datetime]::UtcNow.AddMilliseconds([int]$env:COPILOT_BRIDGE_MOCK_NEWCHAT_MS)
    while ([datetime]::UtcNow -lt $until) { Assert-BridgeActive $context; Start-Sleep -Milliseconds 20 }
}

function Select-BridgeModel($Name) { Write-BridgeEvent selectModel }

function Resume-BridgeConversation($Url) {
    $session.Url=$Url
    Write-BridgeEvent resume
}

function Show-BridgeWindow {
    Write-BridgeEvent show
    Write-BridgeEvent front
}

function Get-BridgeSigninStatus {
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'signin-recover') { $Shared.MockSignedIn=$true }
    $url=if ($Shared['MockSignedIn']) { $BridgeOrigins[0] } else { $env:COPILOT_BRIDGE_MOCK_ORIGIN }
    $null=Get-BridgeOrigin $url
    @{ready=$true;signin=$false}
}

function Hide-BridgeWindow { Write-BridgeEvent hide }

function Get-BridgeSnapshot {
    @{text=$session.Text;toolText='';security=$false;users=$session.Turns;limit=$false;blocked=$false;busy=$false;progress=0;links=@()
        refused=$false;truncated=($session['Truncated'] -eq $true);conversation=$false}
}

function Invoke-Job($Request,$Model) {
    $available=if ($session['Agent']) { $session.Models } else { $Shared.Models }
    if ($Model -notin $available) { throw (New-BridgeFailure model_unavailable model_not_in_menu) }
    if ($Request.prompt -eq 'mock:broken') { throw 'cdp_disconnected' }
    Save-BridgeConversation $session.Url
    Write-BridgeEvent submit
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'input-detail') {
        throw (New-BridgeFailure input_failed focus_not_editor @{stage='focus';plusState='ready';pageKind='chat'
            composerReady=$true;lexicalReady=$true;selectedModel=$true;activeIsEditor=$false;hasFocus=$true
            attempts=20;elapsedMs=2004;before=0;expected=198;firstDiff=-1;text='synthetic-private';note='https://invalid.test/x'})
    }
    if ($Request.prompt -in 'mock:service_busy','mock:input_failed') { throw $Request.prompt.Substring(5) }
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-limit' -and $Model -eq 'Limited') { throw 'model_limit' }
    if ($env:COPILOT_BRIDGE_MOCK_SCENARIO -eq 'model-family' -and $Model -in ($env:COPILOT_BRIDGE_MOCK_LIMITED -split ',')) { throw 'model_limit' }
    $session.Truncated=$Request.prompt -eq 'mock:truncated'
    $session.Turns++
    if ($Request.prompt -match '^mock:delay=(\d+)') {
        $end=[datetime]::UtcNow.AddMilliseconds([int]$Matches[1])
        Publish-BridgeProgress 'partial'
        while ([datetime]::UtcNow -lt $end) { Assert-BridgeActive $context; Start-Sleep -Milliseconds 20 }
    }
    $session.Text=switch ($env:COPILOT_BRIDGE_MOCK_SCENARIO) {
        'turn-count' { [string]$session.Turns }
        'echo-input' { $Request.text }
        default { if ($env:COPILOT_BRIDGE_MOCK_REPLY) { $env:COPILOT_BRIDGE_MOCK_REPLY } else { '{"ok":true}' } }
    }
    $reply=Wait-BridgeResponse $Request @{text='';users=($session.Turns-1)} $Model
    Write-BridgeEvent complete
    $reply
}
function Dispose {
    $Shared.Browser.Child.Dispose()
    $Shared.Browser.Child=$null
}
function Stop-Running { Write-BridgeEvent stop }
function Close-BridgeTab {
    if ($session['Url']) { Write-BridgeEvent closeTab }
    $session.Url=$session.Text=$session.ConversationUrl=$null
    $session.Turns=0
}
