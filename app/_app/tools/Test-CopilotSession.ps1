param()

# Test-CopilotSession.ps1 — launch-owned CDP target selection regression
#
# This test does not launch Edge.  It feeds the actual selector two mocked
# Copilot targets (old first, launch-owned second) plus the local app target and
# verifies descriptor validation/fallback behavior.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$originalDataDir = [Environment]::GetEnvironmentVariable('PDF_KOSEI_DATA_DIR')
$originalLaunchId = [Environment]::GetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID')
$testDataDir = Join-Path ([System.IO.Path]::GetTempPath()) ('kosei-session-' + [guid]::NewGuid().ToString('N'))
$srcDir = Join-Path $root 'src'
$script:fail = 0

function Assert-True {
    param([string]$Name, [bool]$Condition)
    if ($Condition) { Write-Host "  ok   $Name" -ForegroundColor Green }
    else { Write-Host "  FAIL $Name" -ForegroundColor Red; $script:fail++ }
}

try {
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_DATA_DIR', $testDataDir)
    $currentLaunchId = ('a' * 32)
    $otherLaunchId = ('b' * 32)
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID', $currentLaunchId)
    . (Join-Path $srcDir 'Paths.ps1')
    Set-KoseiRoot -Root $root
    . (Join-Path $srcDir 'Settings.ps1')
    . (Join-Path $srcDir 'CopilotClient.ps1')

    $settings = [pscustomobject]@{
        cdp_port = 9444
        copilot_url = 'https://m365.cloud.microsoft/chat/'
        browser_display_mode = 'foreground'
    }
    $old = [pscustomobject]@{
        id = 'old-dedicated-target'; type = 'page';
        url = 'https://m365.cloud.microsoft/chat/';
        webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/old'
    }
    $owned = [pscustomobject]@{
        id = 'launch-owned-target'; type = 'page';
        url = 'https://m365.cloud.microsoft/chat/';
        webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/owned'
    }
    $local = [pscustomobject]@{
        id = 'local-app-target'; type = 'page';
        url = 'http://127.0.0.1:8098/';
        webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/local'
    }
    $targets = @($old, $owned, $local)

    $descriptor = [pscustomobject]@{
        schema = 'kosei-copilot-session-v1'; launch_id = $currentLaunchId
        target_id = 'launch-owned-target'; cdp_port = 9444
        created_at_utc = [DateTime]::UtcNow.ToString('o')
    }
    for ($i = 0; $i -lt 10; $i++) {
        $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets -SessionDescriptor $descriptor
        Assert-True "old first / launch-owned second selects launch target ($i)" ([string]$picked.id -eq 'launch-owned-target')
    }

    $null = Write-KoseiCopilotSessionDescriptor -Settings $settings -TargetId 'launch-owned-target' -LaunchId $currentLaunchId
    $read = Get-KoseiCopilotSessionDescriptor -Settings $settings
    Assert-True 'persisted descriptor is readable and points to target' ($null -ne $read -and [string]$read.target_id -eq 'launch-owned-target')
    Assert-True 'descriptor is nonsecret launch metadata only' ((Get-Content -Raw -LiteralPath (Get-KoseiCopilotSessionPath)) -notmatch 'password|token|cookie|secret')
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets
    Assert-True 'persisted descriptor selects exact launch target' ([string]$picked.id -eq 'launch-owned-target')

    $sessionPath = Get-KoseiCopilotSessionPath
    [System.IO.File]::WriteAllText($sessionPath, '{not-json', (New-Object System.Text.UTF8Encoding($false)))
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets
    Assert-True 'current launch with corrupt descriptor selects no target' ($null -eq $picked)

    [System.IO.File]::WriteAllText($sessionPath, (@{
        schema='kosei-copilot-session-v1'; launch_id=$currentLaunchId; target_id='launch-owned-target'; cdp_port=9444
        created_at_utc = (Get-Date).ToUniversalTime().AddDays(-2).ToString('o')
    } | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets
    Assert-True 'current launch with stale descriptor selects no target' ($null -eq $picked)

    [System.IO.File]::WriteAllText($sessionPath, (@{
        schema='kosei-copilot-session-v1'; launch_id=$otherLaunchId; target_id='launch-owned-target'; cdp_port=9444
        created_at_utc = [DateTime]::UtcNow.ToString('o')
    } | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets
    Assert-True 'current launch with mismatched descriptor selects no target' ($null -eq $picked)

    Remove-Item -LiteralPath $sessionPath -Force
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets @($old, $local)
    Assert-True 'current launch with missing descriptor selects no old or local target' ($null -eq $picked)

    [System.IO.File]::WriteAllText($sessionPath, (@{
        schema='kosei-copilot-session-v1'; launch_id=$currentLaunchId; target_id='missing-target'; cdp_port=9444
        created_at_utc = [DateTime]::UtcNow.ToString('o')
    } | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets @($old, $local)
    Assert-True 'current launch with vanished target selects no old or local target' ($null -eq $picked)

    # Simulate the factored repair path: replacement creation writes a fresh
    # descriptor with the current launch ID, after which exact selection works.
    $null = Write-KoseiCopilotSessionDescriptor -Settings $settings -TargetId 'launch-owned-target' -LaunchId $currentLaunchId
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets
    Assert-True 'current launch replacement descriptor selects the owned target' ([string]$picked.id -eq 'launch-owned-target')

    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets @($local)
    Assert-True 'current launch local-only target set has no selectable page' ($null -eq $picked)

    # Callers without a current launch ID retain the safe legacy discovery
    # behavior: a valid Copilot target may be selected, never the local app.
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID', $null)
    $blank = [pscustomobject]@{
        id = 'descriptor-blank-target'; type = 'page';
        url = 'about:blank';
        webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/blank'
    }
    $unrelated = [pscustomobject]@{
        id = 'descriptor-unrelated-target'; type = 'page';
        url = 'https://example.com/';
        webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/unrelated'
    }
    $legacyDescriptor = [pscustomobject]@{
        schema = 'kosei-copilot-session-v1'; launch_id = $otherLaunchId
        target_id = 'descriptor-blank-target'; cdp_port = 9444
        created_at_utc = [DateTime]::UtcNow.ToString('o')
    }
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets @($blank, $old, $local) -SessionDescriptor $legacyDescriptor
    Assert-True 'legacy valid descriptor for about:blank does not outrank Copilot' ([string]$picked.id -eq 'old-dedicated-target')

    $legacyDescriptor.target_id = 'descriptor-unrelated-target'
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets @($unrelated, $old, $local) -SessionDescriptor $legacyDescriptor
    Assert-True 'legacy valid descriptor for unrelated HTTPS does not outrank Copilot' ([string]$picked.id -eq 'old-dedicated-target')

    [System.IO.File]::WriteAllText($sessionPath, '{not-json', (New-Object System.Text.UTF8Encoding($false)))
    $picked = Select-KoseiCopilotTarget -Settings $settings -Targets $targets
    Assert-True 'legacy caller safely falls back to old Copilot, never local app' ([string]$picked.id -eq 'old-dedicated-target')

    $startText = [System.IO.File]::ReadAllText((Join-Path $root 'Start-KoseiAssist.ps1'), [Text.Encoding]::UTF8)
    $noWarmupBlock = [regex]::Match($startText, '(?s)if \(\$NoWarmup\) \{(.*?)\n\}')
    Assert-True '-NoWarmup block does not launch a fresh Copilot target' ($noWarmupBlock.Success -and $noWarmupBlock.Groups[1].Value -notmatch 'FreshLaunchTarget')

    # --- 冷間起動の二重窓対策: コマンドラインURL窓を起動所有ターゲットとして吸収する ---
    # 前段で LAUNCH_ID を null 化しているため、strict モード用に再設定する。
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID', $currentLaunchId)
    function Get-KoseiCdpTargets {
        param([int]$Port)
        return @(
            [pscustomobject]@{ id = 'cmdline-copilot-target'; type = 'page'; url = 'https://m365.cloud.microsoft/chat/'; webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/cmdline' },
            [pscustomobject]@{ id = 'unrelated-page'; type = 'page'; url = 'https://example.com/'; webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/unrelated' }
        )
    }
    $adopted = Register-KoseiExistingCopilotTarget -Settings $settings
    Assert-True 'cold start adopts the command-line Copilot tab as owned target' ($null -ne $adopted -and [string]$adopted.id -eq 'cmdline-copilot-target')
    $written = Get-KoseiCopilotSessionDescriptor -Settings $settings
    Assert-True 'adopted descriptor records current launch id' ($null -ne $written -and [string]$written.launch_id -eq $currentLaunchId -and [string]$written.target_id -eq 'cmdline-copilot-target')

    $noCopilotTargets = @(
        [pscustomobject]@{ id = 'only-unrelated'; type = 'page'; url = 'https://example.com/'; webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/unrelated2' }
    )
    function Get-KoseiCdpTargets {
        param([int]$Port)
        return $noCopilotTargets
    }
    $fallbackNull = Register-KoseiExistingCopilotTarget -Settings $settings
    Assert-True 'no Copilot-like tab falls back to null (caller creates a fresh window)' ($null -eq $fallbackNull)

    # 呼び出し経路のpin: 冷間分岐は新規窓生成より先に吸収を試み、-FreshLaunchTargetの
    # 有無にかかわらず吸収する(非fresh経路は-NoWarmup後の初回ジョブ等から到達する)。
    $clientText = [System.IO.File]::ReadAllText((Join-Path $root 'src\CopilotClient.ps1'))
    $startFn = [regex]::Match($clientText, '(?s)function Start-KoseiCopilotEdge \{(.*?)\n\}').Value
    Assert-True 'Start-KoseiCopilotEdge wires adoption at both cold paths' (($startFn.Split([string]'Register-KoseiExistingCopilotTarget').Count - 1) -ge 2)
    $coldIdx = $startFn.IndexOf('Wait-KoseiDevTools -Port $port -TimeoutSeconds 30')
    Assert-True 'cold branch exists for ordering pin' ($coldIdx -ge 0)
    $coldBlock = $startFn.Substring($coldIdx)
    Assert-True 'cold FreshLaunchTarget branch adopts before creating a fresh window' ($coldBlock.Contains('Register-KoseiExistingCopilotTarget') -and $coldBlock.IndexOf('Register-KoseiExistingCopilotTarget') -lt $coldBlock.IndexOf('New-KoseiCopilotLaunchTarget'))
    $nonFreshIdx = $startFn.IndexOf('try { $null = Register-KoseiExistingCopilotTarget')
    $pageIdx = if ($nonFreshIdx -ge 0) { $startFn.IndexOf('try{$page=Get-KoseiCopilotPage', $nonFreshIdx) } else { -1 }
    Assert-True 'non-fresh cold path adopts before Get-KoseiCopilotPage' ($nonFreshIdx -ge 0 -and $pageIdx -gt $nonFreshIdx)

    # --- 信頼オリジンの移行ペア（m365.cloud.microsoft ⇔ copilot.cloud.microsoft, MC1462915） ---
    $m365 = 'https://m365.cloud.microsoft/chat/'
    $copilotUrl = 'https://copilot.cloud.microsoft/chat/'
    Assert-True 'origin: configured m365 accepts itself' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $m365 -ActualOrigin 'https://m365.cloud.microsoft')
    Assert-True 'origin: configured m365 accepts the migration target copilot.cloud.microsoft' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $m365 -ActualOrigin 'https://copilot.cloud.microsoft')
    Assert-True 'origin: configured copilot.cloud.microsoft accepts m365 (pair is symmetric)' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $copilotUrl -ActualOrigin 'https://m365.cloud.microsoft')
    Assert-True 'origin: explicit :443 is the standard port' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $m365 -ActualOrigin 'https://copilot.cloud.microsoft:443')
    foreach ($bad in @('http://copilot.cloud.microsoft', 'https://copilot.cloud.microsoft:444', 'https://evil.copilot.cloud.microsoft',
        'https://copilot.cloud.microsoft.example.invalid', 'https://copilotXcloud.microsoft', 'https://login.microsoftonline.com',
        'https://user@copilot.cloud.microsoft', 'https://copilot.microsoft.com', 'https://copilot.com', 'https://www.copilot.com', 'https://example.invalid', '', 'null')) {
        Assert-True "origin: rejects $bad" (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $m365 -ActualOrigin $bad))
    }
    # 職場設定（copilot.cloud.microsoft 側から設定した場合も）は個人用 Copilot を拒否する（グループをまたがない）。
    foreach ($bad in @('https://copilot.microsoft.com', 'https://copilot.com')) {
        Assert-True "origin: configured copilot.cloud.microsoft rejects personal $bad" (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $copilotUrl -ActualOrigin $bad))
    }

    # --- 個人用 Copilot の信頼グループ（copilot.microsoft.com ⇔ copilot.com。職場グループとは独立） ---
    $personal = 'https://copilot.microsoft.com/'
    Assert-True 'personal: configured copilot.microsoft.com accepts itself' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $personal -ActualOrigin 'https://copilot.microsoft.com')
    Assert-True 'personal: configured copilot.microsoft.com accepts the 301 target copilot.com' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $personal -ActualOrigin 'https://copilot.com')
    Assert-True 'personal: final landing URL with query (es=UnauthClick) is compared by origin only' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $personal -ActualOrigin 'https://copilot.com/chat?fromcode=abc&refOrigin=Other&es=UnauthClick')
    Assert-True 'personal: configured copilot.com accepts copilot.microsoft.com (pair is symmetric)' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl 'https://copilot.com/chat/' -ActualOrigin 'https://copilot.microsoft.com')
    foreach ($bad in @('https://m365.cloud.microsoft', 'https://copilot.cloud.microsoft', 'http://copilot.com', 'https://copilot.com:444',
        'https://evil.copilot.com', 'https://www.copilot.com', 'https://copilot.com.example.invalid', 'https://copilotXcom', 'https://login.live.com',
        'https://login.microsoftonline.com', 'https://user@copilot.com', 'https://copilot.microsoft.com.example.invalid', '', 'null')) {
        Assert-True "personal: rejects $bad" (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $personal -ActualOrigin $bad))
    }
    $personalSettings = [pscustomobject]@{ cdp_port = 9444; copilot_url = $personal; browser_display_mode = 'foreground' }
    $personalJson = Get-KoseiTrustedCopilotOriginsJson -Settings $personalSettings
    Assert-True "personal: page JS receives only the personal pair ($personalJson)" ($personalJson -eq '["https://copilot.microsoft.com","https://copilot.com"]')
    Assert-True 'personal: discovery trusts copilot.com tabs but not work tabs' (
        (Test-KoseiTrustedCopilotUrl -Url 'https://copilot.com/chat/conversation/abc?es=UnauthClick' -Settings $personalSettings) -and
        -not (Test-KoseiTrustedCopilotUrl -Url 'https://copilot.cloud.microsoft/chat/' -Settings $personalSettings) -and
        -not (Test-KoseiTrustedCopilotUrl -Url 'https://copilot.com/chat/' -Settings $settings))
    Assert-True 'personal: fresh chat on copilot.com uses /chat/ on the current personal origin' ((Resolve-KoseiFreshChatUrl -Settings $personalSettings -CurrentOrigin 'https://copilot.com') -eq 'https://copilot.com/chat/')
    Assert-True 'personal: fresh chat never moves across groups (work origin falls back to configured personal URL)' ((Resolve-KoseiFreshChatUrl -Settings $personalSettings -CurrentOrigin 'https://copilot.cloud.microsoft') -eq $personal)
    Assert-True 'work: fresh chat never moves across groups (personal origin falls back to configured work URL)' ((Resolve-KoseiFreshChatUrl -Settings $settings -CurrentOrigin 'https://copilot.com') -eq $m365)
    # trusted_copilot_origins で明示的に足した場合だけ追加で信頼する（既定ではまたがない）。
    $withExplicit = [pscustomobject]@{ cdp_port = 9444; copilot_url = $m365; browser_display_mode = 'foreground'; trusted_copilot_origins = @('https://copilot.com') }
    Assert-True 'work: explicit trusted_copilot_origins is the only way to add a personal origin' (
        (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $m365 -ActualOrigin 'https://copilot.com' -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $withExplicit)) -and
        -not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $m365 -ActualOrigin 'https://copilot.microsoft.com' -AdditionalOrigins @(Get-KoseiConfiguredTrustedOrigins -Settings $withExplicit)))
    # 送信・添付の直前確認（ページの実オリジンで判定）も、またがる遷移を止める。
    $originalReadEval = ${function:Invoke-KoseiCdpReadEval}
    function Invoke-KoseiCdpReadEval { param($WebSocketUrl, $Expression, $TimeoutSeconds, $Label) return $script:fakeOrigin }
    $script:fakeOrigin = 'https://copilot.com'
    Assert-True 'send guard: personal settings accept copilot.com' ((Assert-KoseiTrustedCopilotOrigin -WsUrl 'ws://t' -Settings $personalSettings) -eq 'https://copilot.com')
    $crossBlocked = $false
    try { $null = Assert-KoseiTrustedCopilotOrigin -WsUrl 'ws://t' -Settings $settings } catch { $crossBlocked = $true }
    Assert-True 'send guard: work settings refuse to send to personal copilot.com' $crossBlocked
    $script:fakeOrigin = 'https://copilot.cloud.microsoft'
    $crossBlocked = $false
    try { $null = Assert-KoseiTrustedCopilotOrigin -WsUrl 'ws://t' -Settings $personalSettings } catch { $crossBlocked = $true }
    Assert-True 'send guard: personal settings refuse to send to work copilot.cloud.microsoft' $crossBlocked
    Set-Item -Path Function:\Invoke-KoseiCdpReadEval -Value $originalReadEval
    # 設定URLがペア外なら、従来どおり単一オリジンの完全一致だけ（ペアを勝手に足さない）。
    Assert-True 'origin: non-paired configured URL keeps exact single-origin matching' (
        (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl 'https://contoso.example/chat/' -ActualOrigin 'https://contoso.example') -and
        -not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl 'https://contoso.example/chat/' -ActualOrigin 'https://copilot.cloud.microsoft'))
    $originsJson = Get-KoseiTrustedCopilotOriginsJson -Settings $settings
    Assert-True "origin: page JS receives browser-form origins ($originsJson)" ($originsJson -eq '["https://m365.cloud.microsoft","https://copilot.cloud.microsoft"]')

    # trusted_copilot_origins（任意設定）: https オリジンだけを受け付ける。
    $withExtra = [pscustomobject]@{ cdp_port = 9444; copilot_url = 'https://contoso.example/chat/'; browser_display_mode = 'foreground'
        trusted_copilot_origins = @('https://copilot-alt.example', 'http://insecure.example', 'https://path.example/chat', 'https://*.wild.example', 'https://q.example/?a=1', '') }
    $extra = @(Get-KoseiConfiguredTrustedOrigins -Settings $withExtra)
    Assert-True ("trusted_copilot_origins: only https origins are accepted (" + ($extra -join ',') + ")") (($extra -join ',') -eq 'https://copilot-alt.example:443')
    Assert-True 'trusted_copilot_origins: accepted origin is trusted for sending' (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $withExtra.copilot_url -ActualOrigin 'https://copilot-alt.example' -AdditionalOrigins $extra)
    Assert-True 'trusted_copilot_origins: rejected values stay untrusted' (-not (Test-KoseiTrustedCopilotOrigin -ConfiguredUrl $withExtra.copilot_url -ActualOrigin 'https://path.example' -AdditionalOrigins $extra))

    # ターゲット探索: リダイレクト後の copilot.cloud.microsoft タブも Copilot として扱い、無関係なページより優先する。
    $savedLaunch = [Environment]::GetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID')
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID', $null)
    try {
        $unrelated = [pscustomobject]@{ id = 'unrelated'; type = 'page'; url = 'https://www.example.invalid/'; webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/unrelated' }
        $migrated = [pscustomobject]@{ id = 'migrated'; type = 'page'; url = 'https://copilot.cloud.microsoft/chat/conversation/abc'; webSocketDebuggerUrl = 'ws://127.0.0.1:9444/devtools/page/migrated' }
        $picked = Select-KoseiCopilotTarget -Settings $settings -Targets @($unrelated, $migrated) -SessionDescriptor $null
        Assert-True 'discovery: migrated copilot.cloud.microsoft tab is selected' ($null -ne $picked -and [string]$picked.id -eq 'migrated')
        Assert-True 'discovery: Test-KoseiTrustedCopilotUrl matches both hosts exactly' (
            (Test-KoseiTrustedCopilotUrl -Url 'https://copilot.cloud.microsoft/chat/' -Settings $settings) -and
            (Test-KoseiTrustedCopilotUrl -Url 'https://m365.cloud.microsoft/chat/?auth=2' -Settings $settings) -and
            -not (Test-KoseiTrustedCopilotUrl -Url 'https://copilot.cloud.microsoft.example.invalid/' -Settings $settings) -and
            -not (Test-KoseiTrustedCopilotUrl -Url 'http://copilot.cloud.microsoft/' -Settings $settings))
    } finally { [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID', $savedLaunch) }

    # 新規チャットの入れ直し先: 現在のページが移行先オリジンなら、そのオリジンに設定URLのパスを付ける。
    Assert-True 'fresh chat: same origin keeps configured URL' ((Resolve-KoseiFreshChatUrl -Settings $settings -CurrentOrigin 'https://m365.cloud.microsoft') -eq $m365)
    Assert-True 'fresh chat: migrated origin stays on copilot.cloud.microsoft' ((Resolve-KoseiFreshChatUrl -Settings $settings -CurrentOrigin 'https://copilot.cloud.microsoft') -eq 'https://copilot.cloud.microsoft/chat/')
    Assert-True 'fresh chat: untrusted origin falls back to configured URL' ((Resolve-KoseiFreshChatUrl -Settings $settings -CurrentOrigin 'https://login.microsoftonline.com') -eq $m365)
    Assert-True 'fresh chat: unknown origin falls back to configured URL' ((Resolve-KoseiFreshChatUrl -Settings $settings -CurrentOrigin '') -eq $m365)
} finally {
    if (Test-Path -LiteralPath $testDataDir) { Remove-Item -LiteralPath $testDataDir -Recurse -Force -ErrorAction SilentlyContinue }
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_DATA_DIR', $originalDataDir)
    [Environment]::SetEnvironmentVariable('PDF_KOSEI_LAUNCH_ID', $originalLaunchId)
}

if ($script:fail -gt 0) { Write-Host "Test-CopilotSession: FAIL ($script:fail)" -ForegroundColor Red; exit 1 }
Write-Host 'Test-CopilotSession: PASS' -ForegroundColor Green
exit 0
