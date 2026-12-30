param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [Parameter(Mandatory = $true)][string]$ReportPath,
    [int]$WaitPid = 0,
    [ValidateSet('Inspect', 'CheckShellOnly', 'StopShellOnly')][string]$Mode = 'Inspect'
)

$ErrorActionPreference = 'Stop'
$report = 'Could not inspect Windows processes.'

function Test-ServiceTargetsHelper([string]$ServicePathName, [string]$ExpectedHelper) {
    if (!$ServicePathName) { return $false }
    $trimmed = $ServicePathName.Trim()
    $quotedPrefix = '"' + $ExpectedHelper + '"'
    if ($trimmed.StartsWith($quotedPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $rest = $trimmed.Substring($quotedPrefix.Length)
        return ($rest.Length -eq 0 -or [char]::IsWhiteSpace($rest[0]))
    }
    if ($trimmed.StartsWith($ExpectedHelper, [StringComparison]::OrdinalIgnoreCase)) {
        $rest = $trimmed.Substring($ExpectedHelper.Length)
        return ($rest.Length -eq 0 -or [char]::IsWhiteSpace($rest[0]))
    }
    return $false
}

function Get-ManagedDesktopServicePid([string]$ExpectedHelper) {
    $svc = Get-CimInstance Win32_Service -Filter "Name = 'OrbisDesktopService'" -OperationTimeoutSec 10 | Select-Object -First 1
    if ($svc -and $svc.ProcessId -gt 0 -and (Test-ServiceTargetsHelper ([string]$svc.PathName) $ExpectedHelper)) {
        return [int]$svc.ProcessId
    }
    return 0
}

function Test-ProcessInstanceStillAlive([int]$TargetPid, $SnapshotCreationDate) {
    $live = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if ($null -eq $live) { return $false }
    try {
        if ($live.HasExited) { return $false }
    } catch {
        # Access to HasExited can be restricted for cross-session system processes; existence in Get-Process proves liveness.
    }
    if ($null -ne $SnapshotCreationDate) {
        try {
            $liveStartUtc = $live.StartTime.ToUniversalTime()
            $snapStartUtc = ([datetime]$SnapshotCreationDate).ToUniversalTime()
            if ($liveStartUtc -gt $snapStartUtc.AddSeconds(2)) {
                return $false
            }
        } catch {
            # StartTime may throw Win32Exception(5) on protected/cross-session processes; treat as same live instance.
        }
    }
    return $true
}

function Get-SessionWorkerOwnerPid([object]$ProcessEntry, [string]$ExpectedHelper) {
    if ($ProcessEntry.ProcessId -eq $PID) { return 0 }
    $exe = [string]$ProcessEntry.ExecutablePath
    if (!$exe -or ![string]::Equals($exe, $ExpectedHelper, [StringComparison]::OrdinalIgnoreCase)) { return 0 }
    $cmd = [string]$ProcessEntry.CommandLine
    if ($cmd -match '(?:^|\s)--session-worker\s+\S+\s+(\d+)(?:\s|$)') {
        return [int]$Matches[1]
    }
    return 0
}

function Test-SessionWorkerOwnerStillAlive([int]$ClientPid, [object]$WorkerEntry, [hashtable]$ByPid) {
    $owner = $ByPid[$ClientPid]
    if ($null -eq $owner) { return $false }
    if ($owner.CreationDate -and $WorkerEntry.CreationDate -and $owner.CreationDate -gt $WorkerEntry.CreationDate) {
        return $false
    }
    return (Test-ProcessInstanceStillAlive $ClientPid $owner.CreationDate)
}

function Get-OrphanedDrainingSessionWorkerPids([object[]]$ProcessSnapshot, [string]$ExpectedHelper) {
    $byPid = @{}
    foreach ($p in $ProcessSnapshot) {
        $byPid[[int]$p.ProcessId] = $p
    }
    $orphans = @()
    foreach ($p in $ProcessSnapshot) {
        $clientPid = Get-SessionWorkerOwnerPid $p $ExpectedHelper
        if ($clientPid -gt 0 -and -not (Test-SessionWorkerOwnerStillAlive $clientPid $p $byPid)) {
            $orphans += [int]$p.ProcessId
        }
    }
    return $orphans
}

function Wait-SessionWorkersDrained([int[]]$WorkerPids) {
    for ($attempt = 0; $attempt -lt 16; $attempt++) {
        $stillDraining = @($WorkerPids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
        if ($stillDraining.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    }
}

try {
    if ($WaitPid -gt 0) {
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            if (!(Get-Process -Id $WaitPid -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 250
        }
    }

    $root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
    $hostExe = Join-Path $root 'OrbisHost.exe'
    $helperExe = Join-Path $root 'orbis-desktop-helper.exe'
    $pathArgument = '(?:^|[\s"])' + [regex]::Escape($root) + '[^"\r\n]+\.(?:exe|[cm]?js)(?="|\s|$)'

    # Bracket Win32_Process with Win32_Service PID probes before and after the snapshot, and verify
    # liveness of every candidate blocker so an OrbisDesktopService auto-stopping at its 8s idle boundary
    # (or any child exiting mid-snapshot) can never produce a phantom blocker.
    $blockers = @{}
    $blockerCreationDates = @{}
    $blockerIsShell = @{}
    for ($pass = 0; $pass -lt 2; $pass++) {
        $report = 'Could not inspect Windows processes.'
        $managedServicePidBefore = Get-ManagedDesktopServicePid $helperExe
        $processes = @(Get-CimInstance Win32_Process -OperationTimeoutSec 10)
        # A `--session-worker` is parented to Session 0 `OrbisDesktopService` rather than `desktop-bridge.js`;
        # once its interactive proxy client (`<clientPid>`) exits during Host shutdown, let its bounded
        # `ownerWatchdog` (`<= 2.5s`) finish restoring Stage windows and releasing Media Foundation cleanly.
        $orphanWorkerPids = @(Get-OrphanedDrainingSessionWorkerPids $processes $helperExe)
        if ($orphanWorkerPids.Count -gt 0) {
            Wait-SessionWorkersDrained $orphanWorkerPids
            $managedServicePidBefore = Get-ManagedDesktopServicePid $helperExe
            $processes = @(Get-CimInstance Win32_Process -OperationTimeoutSec 10)
        }
        $managedServicePidAfter = Get-ManagedDesktopServicePid $helperExe

        $byPid = @{}
        foreach ($p in $processes) { $byPid[[int]$p.ProcessId] = $p }

        $blockers = @{}
        $blockerCreationDates = @{}
        $blockerIsShell = @{}
        foreach ($process in $processes) {
            if ($process.ProcessId -eq $PID) { continue }
            $procId = [int]$process.ProcessId
            $path = [string]$process.ExecutablePath
            $command = ([string]$process.CommandLine).Replace('/', '\')
            if ((($managedServicePidBefore -gt 0 -and $procId -eq $managedServicePidBefore) -or
                 ($managedServicePidAfter -gt 0 -and $procId -eq $managedServicePidAfter)) -and
                $path -and [string]::Equals($path, $helperExe, [StringComparison]::OrdinalIgnoreCase)) {
                continue
            }
            # Also catch a system Node running a script under the install directory.
            if (($path -and $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) -or
                ($command -match $pathArgument) -or (!$path -and $process.Name -ieq 'OrbisHost.exe')) {
                $blockers[$procId] = $process.Name
                $blockerCreationDates[$procId] = $process.CreationDate
                $blockerIsShell[$procId] = [bool]($path -and [string]::Equals($path, $hostExe, [StringComparison]::OrdinalIgnoreCase))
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
                $recPid = [int]$process.ProcessId
                $blockers[$recPid] = $process.Name
                $blockerCreationDates[$recPid] = $process.CreationDate
                $blockerIsShell[$recPid] = $false
            }
            $report = 'Could not check the Orbis-managed DeepSeek Web port.'
            foreach ($listener in (Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $url.Port)) {
                $owner = $processes | Where-Object ProcessId -eq $listener.OwningProcess | Select-Object -First 1
                $listenPid = [int]$listener.OwningProcess
                $blockers[$listenPid] = if ($owner) { $owner.Name } else { 'DeepSeek Web port' }
                if ($owner) { $blockerCreationDates[$listenPid] = $owner.CreationDate }
                $blockerIsShell[$listenPid] = $false
            }
        }

        foreach ($candPid in @($blockers.Keys)) {
            if (-not (Test-ProcessInstanceStillAlive $candPid $blockerCreationDates[$candPid])) {
                $blockers.Remove($candPid)
                $blockerIsShell.Remove($candPid)
            }
        }

        # Reconcile mid-snapshot client exits: if a --session-worker's proxy client died between the initial
        # CIM snapshot and liveness pruning, drain the newly-orphaned worker and re-verify once.
        $lateOrphans = @()
        foreach ($candPid in @($blockers.Keys)) {
            $entry = $byPid[$candPid]
            if ($null -ne $entry) {
                $ownerPid = Get-SessionWorkerOwnerPid $entry $helperExe
                if ($ownerPid -gt 0 -and -not (Test-SessionWorkerOwnerStillAlive $ownerPid $entry $byPid)) {
                    $lateOrphans += $candPid
                }
            }
        }
        if ($lateOrphans.Count -gt 0 -and $pass -eq 0) {
            Wait-SessionWorkersDrained $lateOrphans
            continue
        }
        break
    }

    if ($blockers.Count -eq 0) { exit 0 }
    $shellOnly = $true
    foreach ($candPid in $blockers.Keys) {
        if (-not $blockerIsShell[$candPid]) {
            $shellOnly = $false
            break
        }
    }
    $lines = @($blockers.GetEnumerator() | Sort-Object Key | ForEach-Object { '{0} (PID {1})' -f $_.Value, $_.Key })
    [IO.File]::WriteAllLines($ReportPath, $lines, [Text.UTF8Encoding]::new($false))
    if ($Mode -eq 'CheckShellOnly') {
        if ($shellOnly) { exit 12 }
        exit 10
    }
    if ($Mode -eq 'StopShellOnly') {
        if (-not $shellOnly) { exit 10 }
        $report = 'Could not stop the unresponsive OrbisHost.exe shell process.'
        foreach ($targetPid in @($blockers.Keys)) {
            $live = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
            if ($live -and $live.Path -and [string]::Equals($live.Path, $hostExe, [StringComparison]::OrdinalIgnoreCase)) {
                Stop-Process -Id $targetPid -Force -ErrorAction Stop
            }
        }
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            $remaining = @($blockers.Keys | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
            if ($remaining.Count -eq 0) { exit 0 }
            Start-Sleep -Milliseconds 250
        }
        exit 10
    }
    exit 10
} catch {
    # Never log process command lines or the contents of the DeepSeek Web record.
    [IO.File]::WriteAllText($ReportPath, $report, [Text.UTF8Encoding]::new($false))
    exit 11
}
