#Requires -Version 5.1
# Package-Release invokes this only after its evidence gate. Publish the manifest last.
function Copy-KoseiReleaseFiles {
    param([Parameter(Mandatory)][string]$StageApp, [Parameter(Mandatory)][string]$DeployTo)
    $ErrorActionPreference = 'Stop'
    $manifestRelative = '_app\release-manifest.json'
    $deployFiles = @(Get-ChildItem -LiteralPath $stageApp -Recurse -File | ForEach-Object { $_.FullName.Substring($stageApp.Length).TrimStart('\', '/') } | Where-Object { $_.Replace('/', '\') -ne $manifestRelative })
    foreach ($relative in @($deployFiles) + @($manifestRelative)) {
        $target = Join-Path $DeployTo $relative
        $targetDir = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }
        Copy-Item -LiteralPath (Join-Path $stageApp $relative) -Destination $target -Force
    }
    return @($deployFiles).Count + 1
}
