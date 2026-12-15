param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [Parameter(Mandatory = $true)][string]$ReportPath
)

$ErrorActionPreference = 'Stop'
$report = 'Could not inspect Windows processes.'
try {
    $root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
    $pathArgument = '(?:^|[\s"])' + [regex]::Escape($root) + '[^"\r\n]+\.(?:exe|[cm]?js)(?="|\s|$)'
    $processes = @(Get-CimInstance Win32_Process -OperationTimeoutSec 10)
    $blockers = @{}
    foreach ($process in $processes) {
        if ($process.ProcessId -eq $PID) { continue }
        $path = [string]$process.ExecutablePath
        $command = ([string]$process.CommandLine).Replace('/', '\')
        # Also catch a system Node running a script under the install directory.
        if (($path -and $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) -or
            ($command -match $pathArgument) -or (!$path -and $process.Name -ieq 'OrbisHost.exe')) {
            $blockers[[int]$process.ProcessId] = $process.Name
        }
    }

    # A detached Orbis-managed DeepSeek Web can use a system executable outside {app}.
    # Do not query its token-bearing URL, modify its record, or stop any process.
    $report = 'Could not verify the Orbis-managed DeepSeek Web record (cache\orbis-web.json).'
    $dshHome = $env:DSH_HOME
    if (!$dshHome -or !$dshHome.Trim() -or $dshHome -eq '~') { $dshHome = Join-Path $env:USERPROFILE '.dsh' }
    elseif ($dshHome -match '^~[/\\]') { $dshHome = Join-Path $env:USERPROFILE $dshHome.Substring(2) }
    $descriptor = Join-Path $dshHome 'cache\orbis-web.json'
    $recordExists = $true
    try { $record = [IO.File]::ReadAllText($descriptor) | ConvertFrom-Json -ErrorAction Stop }
    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { $recordExists = $false }
    if ($recordExists) {
        $url = $null
        if ($null -eq $record -or $record.version -ne 1 -or $record.owner -cne 'orbis' -or
            ($record.pid -isnot [int] -and $record.pid -isnot [long]) -or $record.pid -le 0 -or $record.pid -gt [int]::MaxValue -or
            ![Uri]::TryCreate([string]$record.url, [UriKind]::Absolute, [ref]$url) -or
            $url.Scheme -cne 'http' -or $url.Host -cne '127.0.0.1' -or $url.Port -le 0) {
            throw 'invalid descriptor'
        }
        $recordWritten = [IO.File]::GetLastWriteTimeUtc($descriptor)
        $process = $processes | Where-Object ProcessId -eq $record.pid | Select-Object -First 1
        # A PID reused after the record was published is not that recorded process.
        if ($process -and (!$process.CreationDate -or $process.CreationDate.ToUniversalTime() -le $recordWritten)) {
            $blockers[[int]$process.ProcessId] = $process.Name
        }
        $report = 'Could not check the Orbis-managed DeepSeek Web port.'
        foreach ($listener in (Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $url.Port)) {
            $owner = $processes | Where-Object ProcessId -eq $listener.OwningProcess | Select-Object -First 1
            $blockers[[int]$listener.OwningProcess] = if ($owner) { $owner.Name } else { 'DeepSeek Web port' }
        }
    }

    if ($blockers.Count -eq 0) { exit 0 }
    $lines = @($blockers.GetEnumerator() | Sort-Object Key | ForEach-Object { '{0} (PID {1})' -f $_.Value, $_.Key })
    [IO.File]::WriteAllLines($ReportPath, $lines, [Text.UTF8Encoding]::new($false))
    exit 10
} catch {
    # Never log process command lines or the contents of the DeepSeek Web record.
    [IO.File]::WriteAllText($ReportPath, $report, [Text.UTF8Encoding]::new($false))
    exit 11
}
