# Issue #139 / #110: use real lifecycle functions with isolated CDP/process boundaries.
$ErrorActionPreference='Stop'
$src=Join-Path (Split-Path -Parent $PSScriptRoot) 'src'
$script:checks=0
function Assert-Edge([bool]$Value,[string]$Name) {
    if(-not $Value){throw $Name}; $script:checks++; Write-Host "PASS $Name"
}

# Verify the exact argv Windows creates, including the standalone attach tool.
$tempRoot=Join-Path ([IO.Path]::GetTempPath()) ('kosei-edge139-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempRoot | Out-Null
try {
    $probe=Join-Path $tempRoot 'argv.js'
    [IO.File]::WriteAllText($probe,'console.log(JSON.stringify(process.argv.slice(2)));')
    foreach($case in @('foreground','minimized','fallback','attach-tool')){
        & {
            . (Join-Path $src 'CopilotClient.ps1')
            if($case -eq 'attach-tool'){
                $tokens=$null;$errors=$null
                $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'Test-CopilotAttach.ps1'),[ref]$tokens,[ref]$errors)
                $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-KoseiCopilotEdge'},$true)
                Invoke-Expression $fn.Extent.Text
            }
            $profile=Join-Path $tempRoot 'テスト User\edge-profile'
            $settings=@{cdp_port=1;copilot_url='https://example.invalid/';browser_display_mode=$(if($case -eq 'foreground'){'foreground'}else{'minimized'})}
            $script:launches=@()
            function Write-KoseiLog {}
            function Write-TestEvent {}
            function Test-KoseiDevTools { $false }
            function Wait-KoseiDevTools { $true }
            function Get-KoseiEdgePath { 'not-launched.exe' }
            function Get-KoseiSubDir($Name) { if ($Name -ne 'drop-edge-profile') { throw 'profile collision' }; $profile }
            function Start-Process {
                param($FilePath,$ArgumentList,$WindowStyle)
                $script:launches += [pscustomobject]@{args=@($ArgumentList)}
                if($case -eq 'fallback' -and $script:launches.Count -eq 1){throw 'synthetic minimized launch failure'}
            }
            if($case -eq 'attach-tool'){Start-KoseiCopilotEdge -Port 1 -Url 'https://example.invalid/' -UserDataDir $profile}
            else{Start-KoseiCopilotEdge -Settings $settings}
            Assert-Edge ($script:launches.Count -eq $(if($case -eq 'fallback'){2}else{1})) "$case launch count"
            foreach($launch in $script:launches){
                $output=Join-Path $tempRoot 'argv.json'
                Microsoft.PowerShell.Management\Start-Process -FilePath (Get-Command node).Source -ArgumentList (@(('"'+$probe+'"')) + $launch.args) -WindowStyle Hidden -RedirectStandardOutput $output -Wait
                $argv=@(Get-Content -Raw -LiteralPath $output -Encoding UTF8 | ConvertFrom-Json)
                Assert-Edge (@($argv | Where-Object {$_ -eq ('--user-data-dir='+$profile)}).Count -eq 1) "$case profile arrives as one exact argument"
                Assert-Edge (-not @($argv | Where-Object {$_ -like '--remote-allow-origins=*'}).Count) "$case does not disable Origin restriction"
            }
        }
    }
} finally {
    $resolved=[IO.Path]::GetFullPath($tempRoot)
    if(-not $resolved.StartsWith((Join-Path ([IO.Path]::GetTempPath()) 'kosei-edge139-'),[StringComparison]::OrdinalIgnoreCase)){throw 'unsafe test cleanup path'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
Write-Host "Test-EdgeAutomation: PASS ($script:checks checks)"
