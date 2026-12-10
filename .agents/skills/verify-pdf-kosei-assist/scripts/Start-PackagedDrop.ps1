param([string]$Launcher,[string]$Target,[string]$Reference)
$paths = @($Target)
if ($Reference) { $paths += $Reference }
& $Launcher -Entry Drop -NoTray -Paths $paths
exit $LASTEXITCODE
