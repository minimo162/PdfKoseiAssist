$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. "$root\src\Settings.ps1"
. "$root\src\CopilotClient.ps1"

function Test-DropLocalCdp {
    $endpoint='ws://127.0.0.1:9444/devtools/page/drop'
    $socket=[IO.MemoryStream]::new()
    function Connect-KoseiWebSocket($WebSocketUrl) {
        if ($WebSocketUrl -ne $endpoint) { throw 'wrong DropReview endpoint' }
        return $socket
    }
    function Send-KoseiCdpRequest($WebSocket,$Method,$Params) {
        if ($WebSocket -ne $socket -or $Method -ne 'Runtime.evaluate' -or
            $Params.expression -cne 'document.title' -or !$Params.awaitPromise -or !$Params.returnByValue) { throw 'wrong local evaluation' }
        return 42
    }
    function Receive-KoseiWsMessage($WebSocket,$TimeoutSeconds) {
        return '{"id":42,"result":{"result":{"type":"string","value":"校正"}}}'
    }
    $value=Invoke-KoseiCdpEval -WebSocketUrl $endpoint -Expression 'document.title' -TimeoutSeconds 2
    if ($value -cne '校正' -or $socket.CanRead) { throw 'DropReview result or disposal' }
    Write-Host 'PASS DropReview local CDP'
}

function Test-WorkOrigins {
    $settings=Get-KoseiDefaultSettings
    foreach ($url in 'https://copilot.cloud.microsoft/home','https://m365.cloud.microsoft/chat/') {
        if (!(Test-KoseiTrustedCopilotUrl $url $settings)) { throw "work origin rejected: $url" }
    }
    foreach ($url in 'https://copilot.microsoft.com/','https://copilot.com/','https://copilot.cloud.microsoft.invalid/') {
        $settings.copilot_url=$url
        $settings.trusted_copilot_origins=@($url.TrimEnd('/'))
        if (Test-KoseiTrustedCopilotUrl $url $settings) { throw "untrusted override accepted: $url" }
    }
    if (([uri](Get-KoseiDefaultSettings).copilot_url).Host -ne 'copilot.cloud.microsoft') { throw 'wrong default host' }
    Write-Host 'PASS work origins'
}

Test-DropLocalCdp
Test-WorkOrigins
