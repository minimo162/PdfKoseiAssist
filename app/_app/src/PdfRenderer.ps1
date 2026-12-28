$script:KoseiPdfCache = [ordered]@{}
function Invoke-KoseiPdfWait {
    param($Operation, [type]$ResultType)
    if ($ResultType) {
        $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        } | Select-Object -First 1
        $task = $method.MakeGenericMethod($ResultType).Invoke($null,@($Operation))
    } else {
        $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
        } | Select-Object -First 1
        $task = $method.Invoke($null,@($Operation))
    }
    if (-not $task.Wait(30000)) {
        try { $Operation.Cancel() } catch {}
        throw 'PDF timeout'
    }
    if ($ResultType) { return $task.Result }
}

function Remove-KoseiPdfSession($Key) {
    $entry = $script:KoseiPdfCache[$Key]
    $script:KoseiPdfCache.Remove($Key)
    foreach ($item in @($entry.Doc,$entry.Stream)) {
        if ($item -is [IDisposable]) { $item.Dispose() }
    }
}

function Clear-KoseiPdfSessions {
    foreach ($key in @($script:KoseiPdfCache.Keys)) { Remove-KoseiPdfSession $key }
}

function Get-KoseiPdfSession($Key) {
    $entry = $script:KoseiPdfCache[$Key]
    if ($entry) {
        $script:KoseiPdfCache.Remove($Key)
        $script:KoseiPdfCache[$Key] = $entry
        return $entry
    }
}

function Register-KoseiPdfSession {
    param([byte[]]$Bytes,[string]$ExpectedSha256)
    if (!$Bytes.Length) { throw 'empty_pdf' }
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $key = [BitConverter]::ToString($hash.ComputeHash($Bytes)).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
    if ($ExpectedSha256 -and $key -ne $ExpectedSha256) { throw 'sha256_mismatch' }
    $hit = Get-KoseiPdfSession $key
    if ($hit) { return $hit.Info }

    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $pdfType = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
    $inputStream = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]::new()
    $doc = $null
    try {
        $writer = [Windows.Storage.Streams.DataWriter,Windows.Storage.Streams,ContentType=WindowsRuntime]::new($inputStream)
        try {
            $writer.WriteBytes($Bytes)
            $null = Invoke-KoseiPdfWait ($writer.StoreAsync()) ([uint32])
            $null = $writer.DetachStream()
        } finally { $writer.Dispose() }
        $inputStream.Seek(0)
        $doc = Invoke-KoseiPdfWait ($pdfType::LoadFromStreamAsync($inputStream)) $pdfType
        if ($doc.IsPasswordProtected -or !$doc.PageCount) { throw 'pdf_unreadable' }
        $pages = for ($i=0; $i -lt $doc.PageCount; $i++) {
            $page = $doc.GetPage($i)
            try {
                @{ pageNumber=$i+1; widthPt=[Math]::Round($page.Size.Width*72.0/96.0,4)
                   heightPt=[Math]::Round($page.Size.Height*72.0/96.0,4); rotation=90*[int]$page.Rotation }
            } finally { $page.Dispose() }
        }
        $info = @{ok=$true; sha256=$key; pageCount=$doc.PageCount; isPasswordProtected=$false; pages=@($pages)}
        while ($script:KoseiPdfCache.Count -ge 6) { Remove-KoseiPdfSession @($script:KoseiPdfCache.Keys)[0] }
        $script:KoseiPdfCache[$key] = @{Info=$info; Doc=$doc; Stream=$inputStream}
        return $info
    } catch {
        if ($doc -is [IDisposable]) { $doc.Dispose() }
        $inputStream.Dispose()
        throw
    }
}

function Invoke-KoseiPdfPageRender {
    param([string]$Sha256,[int]$PageNumber,[int]$DestinationWidth=1600,[string]$Format='png')
    $entry = Get-KoseiPdfSession $Sha256
    if (!$entry) { throw 'pdf_session_not_found' }
    if ($PageNumber -lt 1 -or $PageNumber -gt $entry.Info.pageCount) { throw 'invalid_page' }
    $options = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]::new()
    $options.DestinationWidth = [Math]::Min(4096,[Math]::Max(64,$DestinationWidth))
    $encoder = [Windows.Graphics.Imaging.BitmapEncoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
    if ($Format -in 'jpg','jpeg') { $options.BitmapEncoderId = $encoder::JpegEncoderId }
    else { $options.BitmapEncoderId = $encoder::PngEncoderId }
    $outStream = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]::new()
    $page = $null
    try {
        $page = $entry.Doc.GetPage($PageNumber-1)
        Invoke-KoseiPdfWait ($page.RenderToStreamAsync($outStream,$options))
        $outStream.Seek(0)
        $reader = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($outStream)
        $buffer = [IO.MemoryStream]::new()
        try { $reader.CopyTo($buffer); return ,$buffer.ToArray() }
        finally { $reader.Dispose(); $buffer.Dispose() }
    } finally {
        if ($page) { $page.Dispose() }
        $outStream.Dispose()
    }
}
